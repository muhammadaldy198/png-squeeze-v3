// main.ts — png-squeeze v3 entry point.
// Reads every instance under /input/<id>/image.png and writes the squeezed
// PNG to /output/<id>/image.png, creating the output directory per instance.
// Deterministic: fixed work per instance (screening + one deflateBest run),
// no wall clock, no randomness, no environment read as a source of variation.
// The only environment reads are the input/output directory paths, which
// the harness sets (MAKEFUN_INPUT_DIR / MAKEFUN_OUTPUT_DIR).
//
// Wall budget: the whole set must finish in 60 s on 1 CPU. The work per
// instance is bounded: enumerate forms (<=3), screen 3 filter strategies
// each with zlib-6, run deflateBest once on the best candidate
// (2 optimal-parsing iterations, chain 384, 128 KiB blocks).

import { readFileSync, writeFileSync, mkdirSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { decodePng } from './png.mjs';
import { squeezeImage } from './squeeze.mjs';
import { deflateBest } from './deflate.mjs';

const INPUT = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const OUTPUT = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

// Fixed work budget per instance (see header).
const OPTS = { topK: 1, iters: 2, chain: 384, blockTarget: 131072 };

const ids = readdirSync(INPUT).sort();
for (const id of ids) {
  const inPath = join(INPUT, id, 'image.png');
  const buf = readFileSync(inPath);
  const { width, height, rgba } = decodePng(buf);
  const best = squeezeImage(rgba, width, height, deflateBest, OPTS);
  const outDir = join(OUTPUT, id);
  mkdirSync(outDir, { recursive: true });
  writeFileSync(join(outDir, 'image.png'), best.png);
}
