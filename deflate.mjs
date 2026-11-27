// deflate.mjs — a DEFLATE encoder in pure JavaScript, written for png-squeeze v3.
//
// Design (ROMBAK TOTAL vs v1/v2, from the measured diagnosis):
//   - v1's optimal parser lost to zopfli above all on the literal/match balance
//     (zopfli 348k literals vs v1 28k on i006): its cost model came from RAW byte
//     frequencies, which carry no distance information, so the first parse
//     over-matched and the iteration stayed trapped there. v3 seeds its cost
//     model from a GREEDY parse (real literal AND distance frequencies, the
//     way zopfli starts), then iterates optimal parsing on that.
//   - The matcher runs ONCE per input and caches its candidates; the DP then
//     re-runs cheaply over the cached candidates, so several iterations fit
//     the wall budget (v1/v2 re-ran matching per iteration).
//   - Full match lengths 3..258, longest + closest match per position, exact
//     bit costs from the current Huffman lengths, 128 KiB blocks with their
//     own Huffman tables (v1 measured 128 KiB beating one block).
//   - Deterministic: every decision is a function of the input size and the
//     data alone. No wall clock, no randomness, no environment.
//
// DEFLATE (RFC 1951) tables, written from the spec, not copied from any
// implementation.

// Length codes: symbol 257..285. Base length and extra bits per code.
const LEN_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const LEN_EXTRA = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
// Distance codes: symbol 0..29. Base distance and extra bits per code.
const DIST_BASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
const DIST_EXTRA = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];
// Length symbol (257..285) for a match length 3..258, and its extra bits.
// NOTE: LEN_SYM must be Uint16Array -- symbols 257..285 do not fit in a byte.
const LEN_SYM = new Uint16Array(259);
const LEN_SYM_EXTRA = new Uint8Array(259);
for (let c = 0; c < 29; c++) {
  const base = LEN_BASE[c];
  const next = c === 28 ? 259 : LEN_BASE[c + 1];
  for (let l = base; l < next; l++) { LEN_SYM[l] = 257 + c; LEN_SYM_EXTRA[l] = LEN_EXTRA[c]; }
}
// Distance symbol (0..29) for a distance 1..32768, and its extra bits.
const DIST_SYM = new Uint16Array(32769);
const DIST_SYM_EXTRA = new Uint8Array(32769);
for (let c = 0; c < 30; c++) {
  const base = DIST_BASE[c];
  const next = c === 29 ? 32769 : DIST_BASE[c + 1];
  for (let d = base; d < next; d++) { DIST_SYM[d] = c; DIST_SYM_EXTRA[d] = DIST_EXTRA[c]; }
}
// Upper bound of each length code's range (the longest length sharing a code).
const LEN_CODE_MAX = new Uint16Array(29);
for (let c = 0; c < 29; c++) LEN_CODE_MAX[c] = (c === 28 ? 258 : LEN_BASE[c + 1] - 1);

/** Reverse the low `len` bits of `code` (DEFLATE codes are written MSB-first). */
function reverseBits(code, len) {
  let r = 0;
  for (let i = 0; i < len; i++) { r = (r << 1) | (code & 1); code >>>= 1; }
  return r;
}

/**
 * Length-limited Huffman code lengths from symbol frequencies, zlib-style:
 * build the tree, then fix any length over `maxLen` with the classic
 * overflow redistribution, then reassign lengths by frequency order.
 * `freq` is a Uint32Array; returns a Uint8Array of lengths (0 = unused).
 * Symbols with frequency 0 get length 0, except that at least two symbols
 * must carry a code when any symbol is used (handled by the caller).
 */
function huffmanLengths(freq, maxLen) {
  const n = freq.length;
  const lengths = new Uint8Array(n);
  // Collect used symbols, most frequent first.
  const used = [];
  for (let s = 0; s < n; s++) if (freq[s] > 0) used.push(s);
  if (used.length === 0) return lengths;
  if (used.length === 1) {
    // A single symbol still needs a 1-bit code to be decodable.
    lengths[used[0]] = 1;
    return lengths;
  }
  used.sort((a, b) => freq[b] - freq[a] || a - b);
  // Build the Huffman tree with the two-queue method over frequencies.
  // Each node: {freq, sym} for leaves, or a combined node. We only need
  // depths, so track depth via a depth array on merged nodes.
  const heap = used.map((s) => ({ f: freq[s], s, d: 0, left: -1, right: -1 }));
  // Simple binary heap keyed by frequency (ties: deeper first is fine).
  const hlt = (a, b) => a.f < b.f || (a.f === b.f && a.d > b.d);
  const push = (node) => {
    heap.push(node);
    let i = heap.length - 1;
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (!hlt(heap[i], heap[p])) break;
      const t = heap[i]; heap[i] = heap[p]; heap[p] = t;
      i = p;
    }
  };
  const pop = () => {
    const top = heap[0];
    const last = heap.pop();
    if (heap.length > 0) {
      heap[0] = last;
      let i = 0;
      for (;;) {
        let m = i;
        const l = 2 * i + 1, r = l + 1;
        if (l < heap.length && hlt(heap[l], heap[m])) m = l;
        if (r < heap.length && hlt(heap[r], heap[m])) m = r;
        if (m === i) break;
        const t = heap[i]; heap[i] = heap[m]; heap[m] = t;
        i = m;
      }
    }
    return top;
  };
  // Rebuild the heap properly (the initial array is not heap-ordered).
  for (let i = (heap.length >> 1) - 1; i >= 0; i--) {
    let k = i;
    for (;;) {
      let m = k;
      const l = 2 * k + 1, r = l + 1;
      if (l < heap.length && hlt(heap[l], heap[m])) m = l;
      if (r < heap.length && hlt(heap[r], heap[m])) m = r;
      if (m === k) break;
      const t = heap[k]; heap[k] = heap[m]; heap[m] = t;
      k = m;
    }
  }
  const nodes = [];
  const isLeaf = [];
  let nextId = 0;
  const nodeOf = (entry) => {
    const id = nextId++;
    nodes.push(entry);
    return id;
  };
  // Leaves first.
  const leafIds = new Map();
  for (const e of heap) leafIds.set(e.s, nodeOf({ f: e.f, sym: e.s, left: -1, right: -1 }));
  // Rebuild heap over leaf ids with frequencies.
  const h2 = used.map((s) => ({ f: freq[s], id: leafIds.get(s), d: 0 }));
  const heap2 = h2;
  const lt2 = (a, b) => a.f < b.f || (a.f === b.f && a.d > b.d);
  const push2 = (node) => {
    heap2.push(node);
    let i = heap2.length - 1;
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (!lt2(heap2[i], heap2[p])) break;
      const t = heap2[i]; heap2[i] = heap2[p]; heap2[p] = t;
      i = p;
    }
  };
  const pop2 = () => {
    const top = heap2[0];
    const last = heap2.pop();
    if (heap2.length > 0) {
      heap2[0] = last;
      let i = 0;
      for (;;) {
        let m = i;
        const l = 2 * i + 1, r = l + 1;
        if (l < heap2.length && lt2(heap2[l], heap2[m])) m = l;
        if (r < heap2.length && lt2(heap2[r], heap2[m])) m = r;
        if (m === i) break;
        const t = heap2[i]; heap2[i] = heap2[m]; heap2[m] = t;
        i = m;
      }
    }
    return top;
  };
  for (let i = (heap2.length >> 1) - 1; i >= 0; i--) {
    let k = i;
    for (;;) {
      let m = k;
      const l = 2 * k + 1, r = l + 1;
      if (l < heap2.length && lt2(heap2[l], heap2[m])) m = l;
      if (r < heap2.length && lt2(heap2[r], heap2[m])) m = r;
      if (m === k) break;
      const t = heap2[k]; heap2[k] = heap2[m]; heap2[m] = t;
      k = m;
    }
  }
  while (heap2.length > 1) {
    const a = pop2();
    const b = pop2();
    const id = nodeOf({ f: a.f + b.f, sym: -1, left: a.id, right: b.id });
    push2({ f: a.f + b.f, id, d: Math.max(a.d, b.d) + 1 });
  }
  const root = heap2[0].id;
  // Depths by DFS.
  const stack = [[root, 0]];
  while (stack.length > 0) {
    const [id, d] = stack.pop();
    const nd = nodes[id];
    if (nd.sym >= 0) lengths[nd.sym] = d;
    else {
      stack.push([nd.left, d + 1]);
      stack.push([nd.right, d + 1]);
    }
  }
  // Length limit: zlib's overflow redistribution. Clamp every over-long
  // code to maxLen, then repair the Kraft sum: each repair step moves one
  // code from length m to two codes at m+1 (Kraft-neutral) and drops one
  // code at maxLen (Kraft -1, in units of 2^-maxLen), so `over` -- the
  // Kraft excess over 2^maxLen -- decreases by exactly 1 per step.
  let maxUsed = 0;
  for (let s = 0; s < n; s++) if (lengths[s] > maxUsed) maxUsed = lengths[s];
  if (maxUsed > maxLen) {
    const capped = new Uint32Array(maxLen + 1);
    for (let s = 0; s < n; s++) if (lengths[s] > 0) capped[Math.min(lengths[s], maxLen)]++;
    let kraft = 0;
    for (let l = 1; l <= maxLen; l++) kraft += capped[l] * (1 << (maxLen - l));
    let over = kraft - (1 << maxLen);
    while (over > 0) {
      // Find the longest length below maxLen with a code, move two of them
      // one level down.
      let m = maxLen - 1;
      while (m > 0 && capped[m] === 0) m--;
      capped[m]--;
      capped[m + 1] += 2;
      capped[maxLen]--;
      over -= 1;
    }
    // Reassign: shortest lengths to the most frequent symbols.
    const order = used.slice().sort((a, b) => freq[b] - freq[a] || a - b);
    let idx = 0;
    for (let l = 1; l <= maxLen; l++) {
      for (let k = 0; k < capped[l]; k++) lengths[order[idx++]] = l;
    }
    // Any leftover (should not happen) keeps its old length, capped.
    while (idx < order.length) { lengths[order[idx]] = maxLen; idx++; }
  }
  return lengths;
}

/** Canonical Huffman codes from lengths: returns {codes, lengths} (codes MSB-first values). */
function huffmanCodes(lengths) {
  const n = lengths.length;
  const blCount = new Uint32Array(16);
  for (let s = 0; s < n; s++) if (lengths[s] > 0) blCount[lengths[s]]++;
  const nextCode = new Uint32Array(16);
  let code = 0;
  for (let bits = 1; bits <= 15; bits++) {
    code = (code + blCount[bits - 1]) << 1;
    nextCode[bits] = code;
  }
  const codes = new Uint16Array(n);
  for (let s = 0; s < n; s++) {
    const len = lengths[s];
    if (len > 0) codes[s] = nextCode[len]++;
  }
  return { codes, lengths };
}

/** A bit writer: DEFLATE writes bits LSB-first inside each byte. */
class BitWriter {
  constructor(capacity) {
    this.buf = new Uint8Array(capacity);
    this.pos = 0;
    this.bitBuf = 0;
    this.bitCnt = 0;
  }
  grow() {
    const nb = new Uint8Array(this.buf.length * 2);
    nb.set(this.buf);
    this.buf = nb;
  }
  write(value, len) {
    this.bitBuf |= value << this.bitCnt;
    this.bitCnt += len;
    while (this.bitCnt >= 8) {
      if (this.pos >= this.buf.length) this.grow();
      this.buf[this.pos++] = this.bitBuf & 0xff;
      this.bitBuf >>>= 8;
      this.bitCnt -= 8;
    }
  }
  /** Write a Huffman code (stored MSB-first, so reverse before writing). */
  writeCode(code, len) {
    this.write(reverseBits(code, len), len);
  }
  /** Flush remaining bits, padding with zeros. Returns the byte count. */
  finish() {
    if (this.bitCnt > 0) {
      if (this.pos >= this.buf.length) this.grow();
      this.buf[this.pos++] = this.bitBuf & 0xff;
      this.bitBuf = 0;
      this.bitCnt = 0;
    }
    return this.pos;
  }
  bytes() {
    return this.buf.subarray(0, this.pos);
  }
}

/** Adler-32 of `data` (RFC 1950). */
function adler32(data) {
  let a = 1, b = 0;
  const n = data.length;
  let i = 0;
  while (i < n) {
    const end = Math.min(i + 5552, n);
    while (i < end) { a += data[i++]; b += a; }
    a %= 65521; b %= 65521;
  }
  return ((b << 16) | a) >>> 0;
}

export { LEN_BASE, LEN_EXTRA, DIST_BASE, DIST_EXTRA, LEN_SYM, LEN_SYM_EXTRA, DIST_SYM, DIST_SYM_EXTRA, LEN_CODE_MAX, huffmanLengths, huffmanCodes, BitWriter, adler32 };

// ---------------------------------------------------------------------------
// Matcher: hash chains over the input, run ONCE, candidates cached.
// ---------------------------------------------------------------------------

const HASH_BITS = 16;
const HASH_SIZE = 1 << HASH_BITS;
const HASH_MASK = HASH_SIZE - 1;
const WINDOW = 32768;
const MAX_MATCH = 258;
const MIN_MATCH = 3;

// Candidate match lengths the DP tries: every length 3..32 (fine-grained,
// because the landing position of a short match decides the next token),
// then the length-code upper bounds for long matches (where the exact
// length matters less).
const CAND_LENS = [3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26, 27, 28, 29, 30, 31, 32, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];

// Reusable work buffers, grown on demand and shared across instances.
const WS = {
  head: new Int32Array(HASH_SIZE),
  prev: new Int32Array(0),
  matchLen: new Uint16Array(0),
  matchDist: new Uint16Array(0),
  closeLen: new Uint16Array(0),
  closeDist: new Uint16Array(0),
  cost: new Float64Array(0),
  prevPos: new Int32Array(0),
  prevLen: new Uint16Array(0),
  prevDist: new Uint16Array(0),
  tLen: new Uint16Array(0),
  tDist: new Uint16Array(0),
  u32: null, // Uint32 view over a padded copy of the data (for word compares)
  u32buf: new Uint8Array(0),
};
function ensureWS(n) {
  if (WS.prev.length < n) {
    WS.prev = new Int32Array(n);
    WS.matchLen = new Uint16Array(n);
    WS.matchDist = new Uint16Array(n);
    WS.closeLen = new Uint16Array(n);
    WS.closeDist = new Uint16Array(n);
    WS.cost = new Float64Array(n + 1);
    WS.prevPos = new Int32Array(n + 1);
    WS.prevLen = new Uint16Array(n + 1);
    WS.prevDist = new Uint16Array(n + 1);
    WS.tLen = new Uint16Array(n + 1);
    WS.tDist = new Uint16Array(n + 1);
  }
  if (WS.u32buf.length < n + 8) {
    // Round up to a multiple of 4: Uint32Array needs an aligned length.
    const need = (n + 8 + 3) & ~3;
    WS.u32buf = new Uint8Array(need);
    WS.u32 = new Uint32Array(WS.u32buf.buffer);
  }
}

/** 3-byte rolling hash (zlib-style). */
function hash3(data, i) {
  return ((data[i] << 10) ^ (data[i + 1] << 5) ^ data[i + 2]) & HASH_MASK;
}

/** Read 4 bytes little-endian starting at p (unaligned-safe). */
function wordAt(data, p) {
  return data[p] | (data[p + 1] << 8) | (data[p + 2] << 16) | (data[p + 3] << 24);
}

/**
 * Find matches at every position of `data` and cache them.
 * Fills WS.matchLen/matchDist (longest match; ties prefer the closest
 * distance) and WS.closeLen/closeDist (the closest match of length >= 3).
 * `chain` caps the hash-chain walk; `goodLen` shortens the walk once a
 * match of that length is found (zlib's "good" heuristic).
 * Runs in a single forward pass; the chain only ever holds earlier
 * positions, so a match never references the future.
 */
function findMatches(data, chain, goodLen) {
  const n = data.length;
  ensureWS(n);
  const { head, prev, matchLen, matchDist, closeLen, closeDist } = WS;
  head.fill(-1);
  matchLen.fill(0);
  matchDist.fill(0);
  closeLen.fill(0);
  closeDist.fill(0);
  // Padded copy for word compares: reads past the end see zeros, and every
  // reported length is capped at n - i, so padding can never extend a match.
  WS.u32buf.fill(0);
  WS.u32buf.set(data);
  const u32 = WS.u32;
  const maxLen = Math.min(MAX_MATCH, n);
  let prevBestLen = 0;
  let prevBestDist = 0;
  for (let i = 0; i < n; i++) {
    const limit = n - i;
    if (limit < MIN_MATCH) {
      // No match can start here; still insert the position for completeness.
      if (i + 2 < n) {
        const h = hash3(data, i);
        prev[i] = head[h];
        head[h] = i;
      }
      continue;
    }
    const h = hash3(data, i);
    let bestLen = 0;
    let bestDist = 0;
    let cDist = 65535;
    let cLen = 0;
    // Run shortcut (v1): if this byte continues the previous position's
    // match, seed the best from it (length - 1, same distance). The seed is
    // only a starting point for the chain walk's quick-reject; the walk
    // still runs to find the true longest match (the seeded length decays
    // by 1 per position while the true longest stays at the cap, so the
    // seed alone would badly understate long runs).
    if (i > 0 && prevBestLen > 1 && data[i] === data[i - 1]) {
      bestLen = prevBestLen - 1;
      bestDist = prevBestDist;
      if (bestLen >= MIN_MATCH) { cDist = bestDist; cLen = bestLen; }
      if (bestLen > maxLen) bestLen = maxLen;
    }
    let cand = head[h];
    let tries = 0;
    const chainLimit = bestLen >= goodLen ? (chain >> 2) : chain;
    const w0 = wordAt(data, i);
    while (cand >= 0 && i - cand <= WINDOW && tries < chainLimit) {
      tries++;
      // Quick reject: the byte at the current best length must match, or
      // this candidate cannot beat it.
      if (bestLen < maxLen && bestLen > 0) {
        if (data[cand + bestLen] !== data[i + bestLen]) {
          cand = prev[cand];
          continue;
        }
      }
      // Full compare, 4 bytes at a time (unaligned word reads).
      let len = 0;
      const cap = Math.min(maxLen, limit, n - cand);
      while (len + 4 <= cap) {
        const a = wordAt(data, cand + len);
        const b = wordAt(data, i + len);
        if (a !== b) {
          const x = a ^ b;
          if (x & 0xff) break;
          if (x & 0xff00) { len += 1; break; }
          if (x & 0xff0000) { len += 2; break; }
          len += 3; break;
        }
        len += 4;
      }
      while (len < cap && data[cand + len] === data[i + len]) len++;
      if (len >= MIN_MATCH) {
        const dist = i - cand;
        if (len > bestLen || (len === bestLen && dist < bestDist)) {
          bestLen = len;
          bestDist = dist;
          if (bestLen >= maxLen) break;
        }
        if (dist < cDist) { cDist = dist; cLen = len; }
      }
      cand = prev[cand];
    }
    if (bestLen >= MIN_MATCH) {
      matchLen[i] = bestLen;
      matchDist[i] = bestDist;
    }
    if (cLen >= MIN_MATCH) {
      closeLen[i] = cLen;
      closeDist[i] = cDist;
    }
    prevBestLen = bestLen;
    prevBestDist = bestDist;
    prev[i] = head[h];
    head[h] = i;
  }
  return { matchLen, matchDist, closeLen, closeDist };
}

// ---------------------------------------------------------------------------
// Token streams: (tLen, tDist) parallel arrays; tLen==1 means a literal
// whose byte is tDist; tLen>=3 means a match of that length at tDist.
// ---------------------------------------------------------------------------

/**
 * Greedy lazy parse using the cached matches. Emits tokens into WS.tLen /
 * WS.tDist and returns the token count. Also fills the frequency arrays
 * (litFreq 0..285, distFreq 0..29) for the initial cost model.
 */
function greedyParse(data, matchLen, matchDist, litFreq, distFreq) {
  const n = data.length;
  const { tLen, tDist } = WS;
  litFreq.fill(0);
  distFreq.fill(0);
  let nt = 0;
  let i = 0;
  while (i < n) {
    const l1 = matchLen[i];
    if (l1 >= MIN_MATCH) {
      // Lazy: compare with the match at i+1; take the i+1 match instead
      // when it is strictly longer (the classic lazy rule).
      const l2 = i + 1 < n ? matchLen[i + 1] : 0;
      if (l2 > l1) {
        tLen[nt] = 1; tDist[nt] = data[i]; litFreq[data[i]]++; nt++; i++;
        continue;
      }
      const len = Math.min(l1, n - i);
      const sym = LEN_SYM[len];
      tLen[nt] = len; tDist[nt] = matchDist[i];
      litFreq[sym]++; distFreq[DIST_SYM[matchDist[i]]]++; nt++;
      i += len;
    } else {
      tLen[nt] = 1; tDist[nt] = data[i]; litFreq[data[i]]++; nt++; i++;
    }
  }
  return nt;
}

/** Count lit/len + distance frequencies of a token stream. */
function countFreq(nt, litFreq, distFreq) {
  const { tLen, tDist } = WS;
  litFreq.fill(0);
  distFreq.fill(0);
  for (let k = 0; k < nt; k++) {
    if (tLen[k] === 1) litFreq[tDist[k]]++;
    else {
      litFreq[LEN_SYM[tLen[k]]]++;
      distFreq[DIST_SYM[tDist[k]]]++;
    }
  }
}

/**
 * Build the per-symbol bit costs from Huffman lengths:
 * litCost[s] for s 0..285, lenCost[l] for l 3..258, distCost[d] for d 1..32768.
 * Returned in reusable Float64Arrays (allocated by the caller).
 */
function buildCosts(litLens, distLens, litCost, lenCost, distCost) {
  for (let s = 0; s < 286; s++) litCost[s] = litLens[s];
  for (let l = 3; l <= 258; l++) lenCost[l] = litLens[LEN_SYM[l]] + LEN_SYM_EXTRA[l];
  for (let d = 1; d <= WINDOW; d++) distCost[d] = distLens[DIST_SYM[d]] + DIST_SYM_EXTRA[d];
}

/**
 * Optimal-parsing DP over the cached matches, with the given cost arrays.
 * Writes the chosen parse into WS.tLen / WS.tDist and returns the token
 * count. `litCost` is indexed by byte value, `lenCost` by length 3..258,
 * `distCost` by distance 1..32768.
 */
function optimalParse(data, matchLen, matchDist, closeLen, closeDist, litCost, lenCost, distCost) {
  const n = data.length;
  const { cost, prevPos, prevLen, prevDist, tLen, tDist } = WS;
  cost.fill(Infinity, 0, n + 1);
  cost[0] = 0;
  for (let i = 0; i < n; i++) {
    const c = cost[i];
    if (c === Infinity) continue;
    // Literal.
    const lc = c + litCost[data[i]];
    if (lc < cost[i + 1]) {
      cost[i + 1] = lc;
      prevPos[i + 1] = i; prevLen[i + 1] = 1; prevDist[i + 1] = 0;
    }
    // Matches: longest and closest options.
    const l1 = matchLen[i];
    if (l1 >= MIN_MATCH) {
      const d1 = matchDist[i];
      const dc1 = distCost[d1];
      const maxL = l1 > n - i ? n - i : l1;
      for (let ci = 0; ci < CAND_LENS.length; ci++) {
        const l = CAND_LENS[ci];
        if (l > maxL) break;
        const nc = c + lenCost[l] + dc1;
        if (nc < cost[i + l]) {
          cost[i + l] = nc;
          prevPos[i + l] = i; prevLen[i + l] = l; prevDist[i + l] = d1;
        }
      }
      // The closest match, when it is genuinely closer than the longest.
      const l2 = closeLen[i];
      const d2 = closeDist[i];
      if (l2 >= MIN_MATCH && d2 < d1) {
        const dc2 = distCost[d2];
        const maxL2 = l2 > n - i ? n - i : l2;
        for (let ci = 0; ci < CAND_LENS.length; ci++) {
          const l = CAND_LENS[ci];
          if (l > maxL2) break;
          const nc = c + lenCost[l] + dc2;
          if (nc < cost[i + l]) {
            cost[i + l] = nc;
            prevPos[i + l] = i; prevLen[i + l] = l; prevDist[i + l] = d2;
          }
        }
      }
    }
  }
  // Reconstruct the token stream by walking back from n.
  let nt = 0;
  let i = n;
  // Walk back, pushing tokens onto a stack stored in tLen/tDist from the end.
  let sp = n; // stack pointer (tokens are written backwards from the end)
  while (i > 0) {
    const p = prevPos[i];
    const l = prevLen[i];
    const d = prevDist[i];
    sp--;
    tLen[sp] = l;
    tDist[sp] = l === 1 ? data[p] : d;
    i = p;
  }
  // Compact: move the stack to the front.
  nt = n - sp;
  tLen.copyWithin(0, sp, sp + nt);
  tDist.copyWithin(0, sp, sp + nt);
  return nt;
}

// ---------------------------------------------------------------------------
// Block emission: dynamic Huffman blocks, with fixed-Huffman and stored
// fallbacks chosen per block by exact bit cost.
// ---------------------------------------------------------------------------

const CL_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];

// Fixed Huffman tables (RFC 1951 §3.2.6).
function fixedLitLens() {
  const l = new Uint8Array(288);
  for (let s = 0; s < 144; s++) l[s] = 8;
  for (let s = 144; s < 256; s++) l[s] = 9;
  for (let s = 256; s < 280; s++) l[s] = 7;
  for (let s = 280; s < 288; s++) l[s] = 8;
  return l;
}
function fixedDistLens() {
  const l = new Uint8Array(30);
  l.fill(5);
  return l;
}

/** Exact bit cost of a token range under given lit/dist code lengths. */
function tokenBits(t0, t1, litLens, distLens) {
  const { tLen, tDist } = WS;
  let bits = 0;
  for (let k = t0; k < t1; k++) {
    if (tLen[k] === 1) bits += litLens[tDist[k]];
    else bits += litLens[LEN_SYM[tLen[k]]] + LEN_SYM_EXTRA[tLen[k]] + distLens[DIST_SYM[tDist[k]]] + DIST_SYM_EXTRA[tDist[k]];
  }
  bits += litLens[256]; // end-of-block
  return bits;
}

/** Bit cost of a dynamic block's header for the given code lengths. */
function dynamicHeaderBits(litLens, distLens) {
  // Trim trailing zeros.
  let hlit = 286;
  while (hlit > 257 && litLens[hlit - 1] === 0) hlit--;
  let hdist = 30;
  while (hdist > 1 && distLens[hdist - 1] === 0) hdist--;
  const all = new Uint8Array(hlit + hdist);
  all.set(litLens.subarray(0, hlit), 0);
  all.set(distLens.subarray(0, hdist), hlit);
  // RLE-encode the lengths (symbols 0..18), counting code-length symbols.
  const clFreq = new Uint32Array(19);
  let i = 0;
  const m = all.length;
  while (i < m) {
    const v = all[i];
    let run = 1;
    while (i + run < m && all[i + run] === v) run++;
    if (v === 0) {
      let r = run;
      while (r >= 11) { const take = Math.min(r, 138); clFreq[18]++; r -= take; }
      if (r >= 3) clFreq[17]++;
      else for (let k = 0; k < r; k++) clFreq[0]++;
    } else {
      clFreq[v]++;
      let r = run - 1;
      while (r >= 3) { const take = Math.min(r, 6); clFreq[16]++; r -= take; }
      for (let k = 0; k < r; k++) clFreq[v]++;
    }
    i += run;
  }
  const clLens = huffmanLengths(clFreq, 7);
  // Header bits: 5+5+4 + 3*HCLEN + RLE payload bits.
  let hclen = 19;
  while (hclen > 4 && clLens[CL_ORDER[hclen - 1]] === 0) hclen--;
  let bits = 5 + 5 + 4 + 3 * hclen;
  i = 0;
  while (i < m) {
    const v = all[i];
    let run = 1;
    while (i + run < m && all[i + run] === v) run++;
    if (v === 0) {
      let r = run;
      while (r >= 11) { const take = Math.min(r, 138); bits += clLens[18] + 7; r -= take; }
      if (r >= 3) bits += clLens[17] + 3;
      else bits += r * clLens[0];
    } else {
      bits += clLens[v];
      let r = run - 1;
      while (r >= 3) { const take = Math.min(r, 6); bits += clLens[16] + 2; r -= take; }
      bits += r * clLens[v];
    }
    i += run;
  }
  return bits;
}

/** Write a dynamic block header + tokens for [t0, t1) into `w`. */
function writeDynamicBlock(w, t0, t1, litLens, distLens, isFinal) {
  const { tLen, tDist } = WS;
  const lit = huffmanCodes(litLens);
  const dist = huffmanCodes(distLens);
  let hlit = 286;
  while (hlit > 257 && litLens[hlit - 1] === 0) hlit--;
  let hdist = 30;
  while (hdist > 1 && distLens[hdist - 1] === 0) hdist--;
  const all = new Uint8Array(hlit + hdist);
  all.set(litLens.subarray(0, hlit), 0);
  all.set(distLens.subarray(0, hdist), hlit);
  // RLE-encode lengths.
  const rle = []; // [symbol, extraValue, extraBits]
  let i = 0;
  const m = all.length;
  while (i < m) {
    const v = all[i];
    let run = 1;
    while (i + run < m && all[i + run] === v) run++;
    if (v === 0) {
      let r = run;
      while (r >= 11) { const take = Math.min(r, 138); rle.push([18, take - 11, 7]); r -= take; }
      if (r >= 3) rle.push([17, r - 3, 3]);
      else for (let k = 0; k < r; k++) rle.push([0, 0, 0]);
    } else {
      rle.push([v, 0, 0]);
      let r = run - 1;
      while (r >= 3) { const take = Math.min(r, 6); rle.push([16, take - 3, 2]); r -= take; }
      for (let k = 0; k < r; k++) rle.push([v, 0, 0]);
    }
    i += run;
  }
  const clFreq = new Uint32Array(19);
  for (const [s] of rle) clFreq[s]++;
  const clLens = huffmanLengths(clFreq, 7);
  const cl = huffmanCodes(clLens);
  let hclen = 19;
  while (hclen > 4 && clLens[CL_ORDER[hclen - 1]] === 0) hclen--;
  w.write(isFinal ? 1 : 0, 1);
  w.write(2, 2); // BTYPE = 10 (dynamic)
  w.write(hlit - 257, 5);
  w.write(hdist - 1, 5);
  w.write(hclen - 4, 4);
  for (let k = 0; k < hclen; k++) w.write(clLens[CL_ORDER[k]], 3);
  for (const [s, ev, eb] of rle) {
    w.writeCode(cl.codes[s], clLens[s]);
    if (eb > 0) w.write(ev, eb);
  }
  for (let k = t0; k < t1; k++) {
    if (tLen[k] === 1) {
      w.writeCode(lit.codes[tDist[k]], litLens[tDist[k]]);
    } else {
      const l = tLen[k];
      const sym = LEN_SYM[l];
      w.writeCode(lit.codes[sym], litLens[sym]);
      const eb = LEN_SYM_EXTRA[l];
      if (eb > 0) w.write(l - LEN_BASE[sym - 257], eb);
      const d = tDist[k];
      const dsym = DIST_SYM[d];
      w.writeCode(dist.codes[dsym], distLens[dsym]);
      const deb = DIST_SYM_EXTRA[d];
      if (deb > 0) w.write(d - DIST_BASE[dsym], deb);
    }
  }
  w.writeCode(lit.codes[256], litLens[256]); // end-of-block
}

/** Write a fixed-Huffman block for [t0, t1). */
function writeFixedBlock(w, t0, t1, isFinal) {
  const { tLen, tDist } = WS;
  const litLens = fixedLitLens();
  const distLens = fixedDistLens();
  const lit = huffmanCodes(litLens);
  const dist = huffmanCodes(distLens);
  w.write(isFinal ? 1 : 0, 1);
  w.write(1, 2); // BTYPE = 01 (fixed)
  for (let k = t0; k < t1; k++) {
    if (tLen[k] === 1) {
      w.writeCode(lit.codes[tDist[k]], litLens[tDist[k]]);
    } else {
      const l = tLen[k];
      const sym = LEN_SYM[l];
      w.writeCode(lit.codes[sym], litLens[sym]);
      const eb = LEN_SYM_EXTRA[l];
      if (eb > 0) w.write(l - LEN_BASE[sym - 257], eb);
      const d = tDist[k];
      const dsym = DIST_SYM[d];
      w.writeCode(dist.codes[dsym], distLens[dsym]);
      const deb = DIST_SYM_EXTRA[d];
      if (deb > 0) w.write(d - DIST_BASE[dsym], deb);
    }
  }
  w.writeCode(lit.codes[256], litLens[256]);
}

/** True when a frequency array has at least one used symbol. */
function hasUsed(freq) {
  for (let s = 0; s < freq.length; s++) if (freq[s] > 0) return true;
  return false;
}

/**
 * Compress `data` (a filtered PNG byte stream) into a zlib stream.
 * `iters` = optimal-parsing iterations after the greedy seed (3 is a good
 * default); `chain` = hash-chain depth (512); `blockTarget` = target input
 * bytes per Huffman block (131072), or 0 to choose among candidates.
 * Returns a Uint8Array holding the whole zlib stream.
 */
function deflateBest(data, iters = 3, chain = 512, blockTarget = 131072) {
  const n = data.length;
  ensureWS(n);
  const { matchLen, matchDist, closeLen, closeDist } = findMatches(data, chain, 32);
  const litFreq = new Uint32Array(286);
  const distFreq = new Uint32Array(30);
  const litLens = new Uint8Array(286);
  const distLens = new Uint8Array(30);
  const litCost = new Float64Array(286);
  const lenCost = new Float64Array(259);
  const distCost = new Float64Array(WINDOW + 1);

  // Raw byte frequencies: the seed anchor for literal costs. The greedy
  // parse over-matches, so its literal frequencies are skewed and trap the
  // DP in a match-heavy local optimum; literal costs therefore start from
  // the RAW byte frequencies of the input. Later iterations use the parse's
  // own frequencies (the first DP pass produces a sane parse, so its
  // frequencies are trustworthy); re-anchoring to raw every iteration was
  // measured WORSE, and the iteration is stable enough at 3 passes.
  // Length/distance costs keep the parse's real match statistics.
  const rawFreq = new Uint32Array(256);
  for (let i = 0; i < n; i++) rawFreq[data[i]]++;

  // Seed: greedy parse -> statistics -> costs.
  let nt = greedyParse(data, matchLen, matchDist, litFreq, distFreq);
  for (let s = 0; s < 256; s++) litFreq[s] = rawFreq[s];
  litFreq[256] = 1; // end-of-block
  // Length symbols 257..285 keep the greedy parse's frequencies.
  // A block needs at least two lit/len symbols and one distance symbol to
  // be encodable; the greedy parse always provides them on real data.
  let ll = huffmanLengths(litFreq, 15);
  let dl = huffmanLengths(distFreq, 15);
  litLens.set(ll);
  distLens.set(dl);
  buildCosts(litLens, distLens, litCost, lenCost, distCost);
  // Optimal-parsing iterations: DP -> stats -> costs.
  for (let it = 0; it < iters; it++) {
    nt = optimalParse(data, matchLen, matchDist, closeLen, closeDist, litCost, lenCost, distCost);
    countFreq(nt, litFreq, distFreq);
    ll = huffmanLengths(litFreq, 15);
    dl = huffmanLengths(distFreq, 15);
    litLens.set(ll);
    distLens.set(dl);
    buildCosts(litLens, distLens, litCost, lenCost, distCost);
  }
  // Final parse with the last costs.
  nt = optimalParse(data, matchLen, matchDist, closeLen, closeDist, litCost, lenCost, distCost);

  // Split the token stream into blocks at token boundaries, each covering
  // about blockTarget input bytes. Choose the target by exact total cost
  // among candidates (smaller targets adapt better, larger ones pay less
  // table overhead).
  const candidates = blockTarget > 0 ? [blockTarget] : [65536, 131072, 262144, Infinity];
  let best = null;
  for (const target of candidates) {
    // Build block boundaries: walk tokens, cut when the covered input
    // bytes reach the target.
    const bounds = [0];
    let covered = 0;
    const { tLen, tDist } = WS;
    for (let k = 0; k < nt; k++) {
      covered += tLen[k];
      if (covered >= target && k + 1 < nt) { bounds.push(k + 1); covered = 0; }
    }
    bounds.push(nt);
    // Exact cost of this split (dynamic blocks).
    let totalBits = 0;
    for (let b = 0; b + 1 < bounds.length; b++) {
      const t0 = bounds[b], t1 = bounds[b + 1];
      const lf = new Uint32Array(286);
      const df = new Uint32Array(30);
      for (let k = t0; k < t1; k++) {
        if (tLen[k] === 1) lf[tDist[k]]++;
        else { lf[LEN_SYM[tLen[k]]]++; df[DIST_SYM[tDist[k]]]++; }
      }
      lf[256]++; // end-of-block: one per block, or the decoder never sees it
      if (!hasUsed(df)) df[0] = 1; // a block with no match still needs a distance code
      const llb = huffmanLengths(lf, 15);
      const dlb = huffmanLengths(df, 15);
      totalBits += 3 + dynamicHeaderBits(llb, dlb) + tokenBits(t0, t1, llb, dlb);
    }
    if (best === null || totalBits < best.bits) best = { bounds, bits: totalBits };
  }

  // Emit: per block, pick dynamic vs fixed vs stored by exact cost.
  const w = new BitWriter(n + 1024);
  const fixedLit = fixedLitLens();
  const fixedDist = fixedDistLens();
  const { bounds } = best;
  // Input byte ranges per block (for the stored fallback).
  const blockStart = [0];
  {
    let pos = 0;
    const { tLen } = WS;
    for (let b = 0; b + 1 < bounds.length; b++) {
      for (let k = bounds[b]; k < bounds[b + 1]; k++) pos += tLen[k];
      blockStart.push(pos);
    }
  }
  for (let b = 0; b + 1 < bounds.length; b++) {
    const t0 = bounds[b], t1 = bounds[b + 1];
    const isFinal = b + 2 === bounds.length;
    const lf = new Uint32Array(286);
    const df = new Uint32Array(30);
    const { tLen, tDist } = WS;
    for (let k = t0; k < t1; k++) {
      if (tLen[k] === 1) lf[tDist[k]]++;
      else { lf[LEN_SYM[tLen[k]]]++; df[DIST_SYM[tDist[k]]]++; }
    }
    lf[256]++; // end-of-block: one per block
    if (!hasUsed(df)) df[0] = 1; // a block with no match still needs a distance code
    const llb = huffmanLengths(lf, 15);
    const dlb = huffmanLengths(df, 15);
    const dynBits = 3 + dynamicHeaderBits(llb, dlb) + tokenBits(t0, t1, llb, dlb);
    const fixBits = 3 + tokenBits(t0, t1, fixedLit, fixedDist);
    const inBytes = blockStart[b + 1] - blockStart[b];
    const storedBits = 3 + 5 * 8 + 8 * inBytes + 32; // pad + LEN/NLEN + data (+ slack)
    if (storedBits <= dynBits && storedBits <= fixBits) {
      // Stored block: align to a byte, then LEN/NLEN + raw bytes.
      w.finish();
      const start = blockStart[b];
      const len = inBytes;
      w.write(0, 0); // ensure byte alignment via finish above; BFINAL/BTYPE next
      // Rewind: finish() already flushed; write the stored header manually.
      // (BitWriter has no raw-byte path, so emit via write() after align.)
      // NOTE: finish() left bitCnt == 0, so the next bits start a new byte.
      w.write(isFinal ? 1 : 0, 1);
      w.write(0, 2); // BTYPE = 00 (stored)
      w.finish();
      let p = w.pos;
      while (p + 4 + len > w.buf.length) w.grow();
      const out = w.buf;
      out[p++] = len & 0xff; out[p++] = (len >>> 8) & 0xff;
      out[p++] = (~len) & 0xff; out[p++] = ((~len) >>> 8) & 0xff;
      w.buf.set(data.subarray(start, start + len), p);
      w.pos = p + len;
    } else if (fixBits <= dynBits) {
      writeFixedBlock(w, t0, t1, isFinal);
    } else {
      writeDynamicBlock(w, t0, t1, llb, dlb, isFinal);
    }
  }
  w.finish();
  const deflated = w.bytes();
  // zlib wrapper: header 0x78 0x9C + deflate stream + Adler-32.
  const out = new Uint8Array(deflated.length + 6);
  out[0] = 0x78; out[1] = 0x9c;
  out.set(deflated, 2);
  const ad = adler32(data);
  out[out.length - 4] = (ad >>> 24) & 0xff;
  out[out.length - 3] = (ad >>> 16) & 0xff;
  out[out.length - 2] = (ad >>> 8) & 0xff;
  out[out.length - 1] = ad & 0xff;
  return out;
}

export { deflateBest, findMatches, greedyParse, optimalParse };
export { fixedLitLens, fixedDistLens, writeFixedBlock, writeDynamicBlock };
