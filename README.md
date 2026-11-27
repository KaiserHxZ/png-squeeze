# Squeeze a PNG smaller

Lossless PNG re-encoder for make.fun's `png-squeeze-01-run-20261127`:
one program (`node main.ts`) reads the eight stored screenshots under
`/input/<id>/image.png` and writes each one back under
`/output/<id>/image.png` in as few bytes as it can, every pixel exact
including a fully transparent pixel's colour.

How it works (see the header comment in `main.ts` for the full account):

- Its own decoder for the PNGs the contest accepts (bit depth 8,
  non-interlaced, colour types 0/2/3/4/6), including all five filters.
- Per image it analyses opacity, greyness, and the distinct colours,
  then screens exact forms against each other at zlib level 6:
  palette forms (entries ordered by count, luminance, and first
  appearance) when the image holds at most 256 colours, plus a
  channel form (grey / grey+alpha / RGB / RGBA, with a tRNS key
  when a single transparent value can replace the alpha channel).
- Filter plans screened per form: all rows unfiltered, fixed Up /
  Paeth, and per-row minimum-sum and fewest-byte-pairs choices.
- A brute-force filter search on the winning form (each row tried
  under all five filters, deflated at level 4 against the previous
  32 KiB as dictionary), then a final zlib level 9 pass over both
  candidates. The smallest complete PNG wins.
- Deterministic: fixed work per image, no clock, no randomness, no
  reads outside `/input` and `/output`. Two runs write byte-identical
  files. Standard library only; the whole run takes about 13 seconds
  for eight 1280x720 images on one CPU, inside the 60-second budget.

Practice set (kit's `practice/`, scored with the kit checker):
705,538 of 1,000,000, against 420,399 for the house baseline
(fixed-paeth 1.0.0) and 666,667 for an answer at the scale size.
