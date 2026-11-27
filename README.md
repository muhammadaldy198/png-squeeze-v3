# png-squeeze-v3

[![make.fun · png-squeeze-01-run-20261127](https://make.fun/badge/png-squeeze-01-run-20261127.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![Rank](https://make.fun/badge/png-squeeze-01-run-20261127/muhammadaldy198/png-squeeze-v3/rank.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![Reward](https://make.fun/badge/png-squeeze-01-run-20261127/muhammadaldy198/png-squeeze-v3/reward.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)

Squeeze 1280×720 screenshots into the smallest lossless PNG. A complete
rewrite (rebuild #3) of the DEFLATE core: the matcher runs once per input
and caches its candidates, so the optimal-parsing DP re-runs cheaply over
cached candidates instead of re-matching every iteration; the cost model is
seeded from a greedy parse (real literal AND distance frequencies, the way
zopfli starts) with literal costs anchored to the raw byte frequencies so
the iteration cannot fall into the match-heavy trap that capped v1/v2.
Full match lengths 3..258, longest + closest match per position, exact bit
costs from the current Huffman lengths, 128 KiB blocks with their own
Huffman tables, and dynamic / fixed / stored block choice by exact bit cost.

## Layout

- `main.ts` — entry point: reads `/input/<id>/image.png`, writes the
  squeezed PNG to `/output/<id>/image.png`.
- `deflate.mjs` — the DEFLATE encoder (pure JS, no dependencies).
- `png.mjs` — PNG decode/encode, form enumeration (palette / grey / RGB /
  RGBA, tRNS key), and filter strategies.
- `squeeze.mjs` — screens (form, filter) candidates with zlib-6, then runs
  the real deflate on the best one.

## Run

```sh
node main.ts
```

Reads `MAKEFUN_INPUT_DIR` (default `/input`) and `MAKEFUN_OUTPUT_DIR`
(default `/output`). Deterministic: fixed work per instance, no wall clock,
no randomness. One run over the 8-instance practice set fits the 60 s wall
budget on 1 CPU.

## Licence

MIT — see `LICENSE`.
