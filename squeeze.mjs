// squeeze.mjs — screen forms and filters, pick the smallest PNG.
// Two stages, like the kit's scale: (1) rank every (form, filter) candidate
// with a fast zlib-6 cost; (2) run the real deflateBest on the top few and
// keep the smallest total PNG. Deterministic: fixed candidate order, fixed
// work, no clock, no randomness.

import zlib from 'node:zlib';
import {
  decodePng, encodePng, formRows, filterImage, minsumChoice,
  enumerateForms,
} from './png.mjs';

/** zlib-6 size of a byte stream (the screening cost). */
export function zlib6Size(buf) {
  return zlib.deflateSync(buf, { level: 6 }).length;
}

/** Chunk overhead of a form: PLTE + tRNS bytes (excluding IDAT). */
export function formOverhead(form) {
  let n = 0;
  if (form.colourType === 3 && form.palette) {
    const per = form.palette._entryBytes || 3;
    const count = form.palette.length / per;
    n += 12 + count * 3; // PLTE chunk
    if (per === 4) {
      let tlen = count;
      while (tlen > 0 && form.palette[(tlen - 1) * 4 + 3] === 255) tlen--;
      if (tlen > 0) n += 12 + tlen; // tRNS chunk
    }
  }
  if (form.trnsKey) n += 12 + 6; // tRNS chunk (6 bytes)
  return n;
}

/**
 * Screen one form: build its rows, try the filter strategies, and return
 * the candidates sorted by (zlib-6 size + form overhead).
 * Strategies: single filter 0, single filter 4 (Paeth), and per-row minsum.
 * (Trying all five single filters costs five zlib-6 runs per form for
 * almost no gain: 0 and 4 win nearly every row-set in practice.)
 */
export function screenForm(rgba, width, height, form) {
  const { rows, stride, ch } = formRows(rgba, width, height, form);
  const bpp = ch;
  const overhead = formOverhead(form);
  const cands = [];
  for (const f of [0, 4]) {
    const filtered = filterImage(rows, width, height, stride, bpp, f);
    cands.push({ form, filter: 'single-' + f, filtered, cost: zlib6Size(filtered) + overhead });
  }
  const choice = minsumChoice(rows, width, height, stride, bpp);
  const filtered = filterImage(rows, width, height, stride, bpp, choice);
  cands.push({ form, filter: 'minsum', filtered, cost: zlib6Size(filtered) + overhead });
  cands.sort((a, b) => a.cost - b.cost || (a.filter < b.filter ? -1 : 1));
  return cands;
}

/**
 * Squeeze one image to its smallest PNG.
 * `deflate` is the deflateBest function (injected so tests can substitute).
 * `opts`: { topK, iters, chain, blockTarget } — the wall budget is fixed
 * work, never the clock, so these are constants, not time cutoffs.
 * Returns { png, form, filter, idatBytes, totalBytes }.
 */
export function squeezeImage(rgba, width, height, deflate, opts = {}) {
  const { topK = 1, iters = 2, chain = 384, blockTarget = 131072 } = opts;
  const forms = enumerateForms(rgba);
  let all = [];
  for (const form of forms) {
    all = all.concat(screenForm(rgba, width, height, form));
  }
  all.sort((a, b) => a.cost - b.cost || (a.form.name < b.form.name ? -1 : 1) || (a.filter < b.filter ? -1 : 1));
  const best = { totalBytes: Infinity };
  const seen = new Set();
  let tried = 0;
  for (const cand of all) {
    if (tried >= topK) break;
    const key = cand.form.name + '|' + cand.filter;
    if (seen.has(key)) continue;
    seen.add(key);
    tried++;
    const idat = deflate(cand.filtered, iters, chain, blockTarget);
    const png = encodePng(width, height, cand.form, idat);
    if (png.length < best.totalBytes) {
      best.png = png;
      best.form = cand.form;
      best.filter = cand.filter;
      best.idatBytes = idat.length;
      best.totalBytes = png.length;
    }
  }
  return best;
}

/** Convenience: squeeze a PNG file's bytes. */
export function squeezePngBytes(buf, deflate, opts = {}) {
  const { width, height, rgba } = decodePng(buf);
  return squeezeImage(rgba, width, height, deflate, opts);
}
