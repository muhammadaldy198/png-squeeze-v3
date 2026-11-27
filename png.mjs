// png.mjs — PNG decode/encode + form and filter enumeration, written for
// png-squeeze v3 from the PNG specification and the kit's scale.mjs.
// No entry code from v1/v2 was read (RE-AUTHOR rule).
//
// A decoded image is { width, height, rgba: Uint8Array (w*h*4) }.
// A "form" is a colour type + bit depth 8 + a palette (for type 3) + an
// optional transparent colour key (tRNS), plus the filtered byte stream
// that feeds the DEFLATE encoder.

import zlib from 'node:zlib';

/** CRC-32 (PNG polynomial), table-driven. */
const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    t[n] = c >>> 0;
  }
  return t;
})();
function crc32(buf, start, end) {
  let c = 0xffffffff;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

/** Parse a PNG file into { width, height, colourType, bitDepth, plte, trns, rgba }. */
export function decodePng(buf) {
  if (buf[0] !== 0x89 || buf[1] !== 0x50 || buf[2] !== 0x4e || buf[3] !== 0x47) {
    throw new Error('not a PNG');
  }
  let pos = 8;
  let width = 0, height = 0, bitDepth = 8, colourType = 6;
  let plte = null, trns = null;
  const idat = [];
  while (pos + 8 <= buf.length) {
    const len = buf.readUInt32BE(pos);
    const type = buf.toString('ascii', pos + 4, pos + 8);
    const data = buf.subarray(pos + 8, pos + 8 + len);
    if (type === 'IHDR') {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      bitDepth = data[8];
      colourType = data[9];
      if (data[10] !== 0 || data[11] !== 0 || data[12] !== 0) throw new Error('unsupported PNG (compression/filter/interlace)');
    } else if (type === 'PLTE') {
      plte = data;
    } else if (type === 'tRNS') {
      trns = data;
    } else if (type === 'IDAT') {
      idat.push(data);
    } else if (type === 'IEND') {
      break;
    }
    pos += 12 + len;
  }
  if (bitDepth !== 8) throw new Error('only 8-bit PNG supported');
  const raw = zlib.inflateSync(Buffer.concat(idat));
  const rgba = unfilter(raw, width, height, colourType, plte, trns);
  return { width, height, colourType, bitDepth, plte, trns, rgba };
}

function channelsOf(colourType) {
  return colourType === 0 ? 1 : colourType === 2 ? 3 : colourType === 3 ? 1 : colourType === 4 ? 2 : 4;
}

/** Unfilter scanlines and expand to RGBA. */
function unfilter(raw, width, height, colourType, plte, trns) {
  const ch = channelsOf(colourType);
  const bpp = ch; // bytes per pixel for filtering (bit depth 8)
  const stride = width * ch;
  const rgba = new Uint8Array(width * height * 4);
  let src = 0;
  let prev = new Uint8Array(stride);
  for (let y = 0; y < height; y++) {
    const f = raw[src++];
    const row = raw.subarray(src, src + stride);
    src += stride;
    const cur = new Uint8Array(stride);
    for (let x = 0; x < stride; x++) {
      const a = x >= bpp ? cur[x - bpp] : 0;
      const b = prev[x];
      const c = x >= bpp ? prev[x - bpp] : 0;
      let v = row[x];
      if (f === 1) v = (v + a) & 0xff;
      else if (f === 2) v = (v + b) & 0xff;
      else if (f === 3) v = (v + ((a + b) >> 1)) & 0xff;
      else if (f === 4) {
        const p = a + b - c;
        const pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
        const pr = pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
        v = (v + pr) & 0xff;
      }
      cur[x] = v;
    }
    prev = cur;
    // Expand to RGBA.
    for (let x = 0; x < width; x++) {
      const o = (y * width + x) * 4;
      if (colourType === 6) {
        rgba[o] = cur[x * 4]; rgba[o + 1] = cur[x * 4 + 1]; rgba[o + 2] = cur[x * 4 + 2]; rgba[o + 3] = cur[x * 4 + 3];
      } else if (colourType === 2) {
        rgba[o] = cur[x * 3]; rgba[o + 1] = cur[x * 3 + 1]; rgba[o + 2] = cur[x * 3 + 2]; rgba[o + 3] = 255;
      } else if (colourType === 0) {
        const g = cur[x];
        rgba[o] = g; rgba[o + 1] = g; rgba[o + 2] = g; rgba[o + 3] = 255;
      } else if (colourType === 4) {
        const g = cur[x * 2];
        rgba[o] = g; rgba[o + 1] = g; rgba[o + 2] = g; rgba[o + 3] = cur[x * 2 + 1];
      } else if (colourType === 3) {
        const idx = cur[x];
        rgba[o] = plte[idx * 3]; rgba[o + 1] = plte[idx * 3 + 1]; rgba[o + 2] = plte[idx * 3 + 2];
        rgba[o + 3] = trns && idx < trns.length ? trns[idx] : 255;
      }
    }
  }
  return rgba;
}

// ---------------------------------------------------------------------------
// Filtering: turn RGBA pixels into a filtered byte stream for one form.
// A form is { colourType, palette (Uint8Array, for type 3), trnsKey }.
// The filtered stream is rows of (filter-byte + filtered row bytes).
// ---------------------------------------------------------------------------

/** Build the unfiltered byte rows for a form (no filter byte, raw samples). */
export function formRows(rgba, width, height, form) {
  const { colourType, palette, trnsKey } = form;
  const ch = channelsOf(colourType);
  const stride = width * ch;
  const rows = new Uint8Array(height * stride);
  if (colourType === 6) {
    rows.set(rgba);
  } else if (colourType === 2) {
    for (let i = 0, j = 0; i < rgba.length; i += 4, j += 3) {
      rows[j] = rgba[i]; rows[j + 1] = rgba[i + 1]; rows[j + 2] = rgba[i + 2];
    }
  } else if (colourType === 0) {
    // Greyscale: use the red channel (callers only use this when R==G==B).
    for (let i = 0, j = 0; i < rgba.length; i += 4, j++) rows[j] = rgba[i];
  } else if (colourType === 4) {
    for (let i = 0, j = 0; i < rgba.length; i += 4, j += 2) {
      rows[j] = rgba[i]; rows[j + 1] = rgba[i + 3];
    }
  } else if (colourType === 3) {
    // Palette indices: caller supplies a Map from RGBA key to index.
    const indexOf = form.indexOf;
    for (let i = 0, j = 0; i < rgba.length; i += 4, j++) {
      const key = (rgba[i] << 24) | (rgba[i + 1] << 16) | (rgba[i + 2] << 8) | rgba[i + 3];
      rows[j] = indexOf.get(key);
    }
  }
  return { rows, stride, ch };
}

const FILTERS = [0, 1, 2, 3, 4];

/** Apply one filter to a row (returns a new Uint8Array). */
export function filterRow(row, prev, bpp, filter) {
  const out = new Uint8Array(row.length);
  for (let x = 0; x < row.length; x++) {
    const a = x >= bpp ? row[x - bpp] : 0;
    const b = prev ? prev[x] : 0;
    const c = x >= bpp && prev ? prev[x - bpp] : 0;
    let pred = 0;
    if (filter === 1) pred = a;
    else if (filter === 2) pred = b;
    else if (filter === 3) pred = (a + b) >> 1;
    else if (filter === 4) {
      const p = a + b - c;
      const pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
      pred = pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
    }
    out[x] = (row[x] - pred) & 0xff;
  }
  return out;
}

/**
 * Filter all rows with a per-row filter choice.
 * `choice` is a Uint8Array of length height (filter per row) or a single
 * filter number for all rows. Returns the filtered stream (filter byte +
 * filtered row, per row).
 */
export function filterImage(rows, width, height, stride, bpp, choice) {
  const out = new Uint8Array(height * (stride + 1));
  let prev = null;
  for (let y = 0; y < height; y++) {
    const row = rows.subarray(y * stride, (y + 1) * stride);
    const f = typeof choice === 'number' ? choice : choice[y];
    out[y * (stride + 1)] = f;
    const fr = filterRow(row, prev, bpp, f);
    out.set(fr, y * (stride + 1) + 1);
    prev = row;
  }
  return out;
}

/** Sum of absolute values of signed bytes (the "minsum" filter heuristic). */
export function rowCost(filtered) {
  let s = 0;
  for (let i = 0; i < filtered.length; i++) {
    const v = filtered[i];
    s += v < 128 ? v : 256 - v;
  }
  return s;
}

/** Per-row minsum filter choice: for each row, pick the filter (0-4) with the smallest rowCost. */
export function minsumChoice(rows, width, height, stride, bpp) {
  const choice = new Uint8Array(height);
  let prev = null;
  for (let y = 0; y < height; y++) {
    const row = rows.subarray(y * stride, (y + 1) * stride);
    let best = 0, bestCost = Infinity;
    for (const f of FILTERS) {
      const fr = filterRow(row, prev, bpp, f);
      const c = rowCost(fr);
      if (c < bestCost) { bestCost = c; best = f; }
    }
    choice[y] = best;
    prev = row;
  }
  return choice;
}

/**
 * Paeth-predictor "sum of absolute differences" used by libpng's default:
 * pick the filter whose filtered row has the smallest sum of |signed byte|.
 * (Same as minsum; kept as an alias for clarity.)
 */
export const paethChoice = minsumChoice;

// ---------------------------------------------------------------------------
// Form enumeration.
// ---------------------------------------------------------------------------

/** Count distinct colours (RGBA keys). Returns a Map key->count. */
export function colourCounts(rgba) {
  const counts = new Map();
  for (let i = 0; i < rgba.length; i += 4) {
    const key = (rgba[i] << 24) | (rgba[i + 1] << 16) | (rgba[i + 2] << 8) | rgba[i + 3];
    counts.set(key, (counts.get(key) || 0) + 1);
  }
  return counts;
}

/** True when every pixel is greyscale (R==G==B). */
export function isGrey(rgba) {
  for (let i = 0; i < rgba.length; i += 4) {
    if (rgba[i] !== rgba[i + 1] || rgba[i] !== rgba[i + 2]) return false;
  }
  return true;
}

/** True when every pixel is opaque (A==255). */
export function isOpaque(rgba) {
  for (let i = 3; i < rgba.length; i += 4) if (rgba[i] !== 255) return false;
  return true;
}

/**
 * Find a single fully-transparent colour value that no opaque pixel uses.
 * Returns { r, g, b } or null. (Enables a tRNS key instead of an alpha channel.)
 */
export function transparentKey(rgba) {
  const usedByOpaque = new Set();
  let transparent = null;
  for (let i = 0; i < rgba.length; i += 4) {
    if (rgba[i + 3] === 0) {
      if (!transparent) transparent = { r: rgba[i], g: rgba[i + 1], b: rgba[i + 2] };
    } else {
      usedByOpaque.add((rgba[i] << 16) | (rgba[i + 1] << 8) | rgba[i + 2]);
    }
  }
  if (!transparent) return null;
  const key = (transparent.r << 16) | (transparent.g << 8) | transparent.b;
  if (usedByOpaque.has(key)) return null;
  return transparent;
}

/**
 * Build a palette (count order) from colour counts.
 * Returns { palette: Uint8Array (n*3 or n*4), indexOf: Map key->index }.
 * `withAlpha` keeps a 4th byte per entry (used only when needed).
 */
export function paletteFromCounts(counts, withAlpha) {
  const entries = [...counts.entries()].sort((a, b) => b[1] - a[1] || a[0] - b[0]);
  const n = entries.length;
  const palette = new Uint8Array(n * (withAlpha ? 4 : 3));
  palette._entryBytes = withAlpha ? 4 : 3;
  const indexOf = new Map();
  entries.forEach(([key,], i) => {
    indexOf.set(key, i);
    palette[i * (withAlpha ? 4 : 3)] = (key >>> 24) & 0xff;
    palette[i * (withAlpha ? 4 : 3) + 1] = (key >>> 16) & 0xff;
    palette[i * (withAlpha ? 4 : 3) + 2] = (key >>> 8) & 0xff;
    if (withAlpha) palette[i * 4 + 3] = key & 0xff;
  });
  return { palette, indexOf };
}

/**
 * Enumerate candidate forms for an image, following the kit's formsOf.
 * Only VALID forms are offered: a form without an alpha channel (type 0/2,
 * or a tRNS key) is offered only when the image is opaque or a valid
 * transparent key exists; otherwise the alpha-carrying form (type 4/6) is
 * the only non-palette option. Offering an alpha-less form for a
 * transparent image would silently drop the alpha (lossy).
 *  - <=256 colours -> palette forms only (count order; luminance order).
 *  - grey -> grey forms (type 0 opaque or tRNS key; type 4 with alpha).
 *  - otherwise RGB (type 2 opaque or tRNS key) or RGBA (type 6).
 * Returns an array of form objects { colourType, palette, indexOf, trnsKey, name }.
 */
export function enumerateForms(rgba) {
  const counts = colourCounts(rgba);
  const grey = isGrey(rgba);
  const opaque = isOpaque(rgba);
  const tkey = transparentKey(rgba);
  const forms = [];
  if (counts.size <= 256) {
    const { palette, indexOf } = paletteFromCounts(counts, !opaque);
    forms.push({ colourType: 3, palette, indexOf, trnsKey: null, name: 'palette-count' });
    // Luminance order palette (a second order; often better for gradients).
    const lum = [...counts.entries()].sort((a, b) => {
      const la = 0.299 * ((a[0] >>> 24) & 0xff) + 0.587 * ((a[0] >>> 16) & 0xff) + 0.114 * ((a[0] >>> 8) & 0xff);
      const lb = 0.299 * ((b[0] >>> 24) & 0xff) + 0.587 * ((b[0] >>> 16) & 0xff) + 0.114 * ((b[0] >>> 8) & 0xff);
      return la - lb || a[0] - b[0];
    });
    const pal2 = new Uint8Array(counts.size * (!opaque ? 4 : 3));
    pal2._entryBytes = !opaque ? 4 : 3;
    const idx2 = new Map();
    lum.forEach(([key,], i) => {
      idx2.set(key, i);
      pal2[i * (!opaque ? 4 : 3)] = (key >>> 24) & 0xff;
      pal2[i * (!opaque ? 4 : 3) + 1] = (key >>> 16) & 0xff;
      pal2[i * (!opaque ? 4 : 3) + 2] = (key >>> 8) & 0xff;
      if (!opaque) pal2[i * 4 + 3] = key & 0xff;
    });
    forms.push({ colourType: 3, palette: pal2, indexOf: idx2, trnsKey: null, name: 'palette-luminance' });
    return forms;
  }
  if (grey) {
    if (opaque) forms.push({ colourType: 0, palette: null, indexOf: null, trnsKey: null, name: 'grey' });
    else {
      if (tkey) forms.push({ colourType: 0, palette: null, indexOf: null, trnsKey: tkey, name: 'grey-key' });
      forms.push({ colourType: 4, palette: null, indexOf: null, trnsKey: null, name: 'grey-alpha' });
    }
    return forms;
  }
  // Colour.
  if (opaque) {
    forms.push({ colourType: 2, palette: null, indexOf: null, trnsKey: null, name: 'rgb' });
  } else {
    if (tkey) forms.push({ colourType: 2, palette: null, indexOf: null, trnsKey: tkey, name: 'rgb-key' });
    forms.push({ colourType: 6, palette: null, indexOf: null, trnsKey: null, name: 'rgba' });
  }
  return forms;
}

// ---------------------------------------------------------------------------
// PNG writing.
// ---------------------------------------------------------------------------

function chunk(type, data) {
  const out = Buffer.alloc(12 + data.length);
  out.writeUInt32BE(data.length, 0);
  out.write(type, 4, 'ascii');
  Buffer.from(data).copy(out, 8);
  out.writeUInt32BE(crc32(out, 4, 8 + data.length), 8 + data.length);
  return out;
}

/**
 * Write a PNG from a filtered IDAT payload and a form.
 * `idat` is the compressed (zlib) stream. `form` carries colourType,
 * palette, trnsKey. Returns a Buffer.
 */
export function encodePng(width, height, form, idat) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = form.colourType;
  ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
  const parts = [Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr)];
  if (form.colourType === 3 && form.palette) {
    // PLTE: RGB triplets only (alpha, when present, goes in tRNS).
    parts.push(chunk('PLTE', plteFromPalette(form.palette)));
    const per = form.palette._entryBytes || 3;
    if (per === 4) {
      const count = form.palette.length / 4;
      const trns = Buffer.alloc(count);
      for (let i = 0; i < count; i++) trns[i] = form.palette[i * 4 + 3];
      // Trim trailing 255s (tRNS may be shorter than PLTE).
      let tlen = count;
      while (tlen > 0 && trns[tlen - 1] === 255) tlen--;
      if (tlen > 0) parts.push(chunk('tRNS', trns.subarray(0, tlen)));
    }
  }
  if (form.trnsKey) {
    // tRNS key: grey (type 0) takes one 16-bit sample; RGB (type 2) takes
    // three 16-bit samples (R, G, B).
    if (form.colourType === 0) {
      const trns = Buffer.alloc(2);
      trns.writeUInt16BE(form.trnsKey.r, 0);
      parts.push(chunk('tRNS', trns));
    } else {
      const trns = Buffer.alloc(6);
      trns.writeUInt16BE(form.trnsKey.r, 0);
      trns.writeUInt16BE(form.trnsKey.g, 2);
      trns.writeUInt16BE(form.trnsKey.b, 4);
      parts.push(chunk('tRNS', trns));
    }
  }
  parts.push(chunk('IDAT', idat));
  parts.push(chunk('IEND', Buffer.alloc(0)));
  return Buffer.concat(parts);
}

/** Extract RGB triplets from a palette built as 3 or 4 bytes per entry. */
function plteFromPalette(palette) {
  // Heuristic: if length is divisible by 4 and the 4th bytes look like alpha
  // (not all 255 is fine either way), prefer 4-byte entries when the caller
  // built it that way. The palette length alone is ambiguous, so the form
  // records its entry size on a non-enumerable property set by the caller.
  const per = palette._entryBytes || 3;
  const count = palette.length / per;
  const out = Buffer.alloc(count * 3);
  for (let i = 0; i < count; i++) {
    out[i * 3] = palette[i * per];
    out[i * 3 + 1] = palette[i * per + 1];
    out[i * 3 + 2] = palette[i * per + 2];
  }
  return out;
}
