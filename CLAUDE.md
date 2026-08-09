# Mpeg2Js - conventions

Pure-JavaScript MPEG-2 video decoder (ISO/IEC 13818-2 / ITU-T H.262), Main Profile @ Main
Level, for the browser. Standalone library. Read `README.md` first, then
`docs/conformance-checklist.md` before touching any bitstream code.

## Hard rules

- **The shipped library must stay free of commercial encumbrance.** Everything in `src/` is
  original work written from the format specification. Do not copy, port, or transliterate
  third-party source into it, and do not reimplement someone else's code closely enough to
  be a derivative of it. Read `docs/licensing.md` before adding anything to `src/`.
- **Zero runtime dependencies.** No npm packages ship in `src/`. Node and ffmpeg are
  dev-time only, used by `tools/` and `test/`.
- **No server-side runtime dependency of any kind.** The library must work from a static
  file server. In particular: do not require `SharedArrayBuffer`, because it needs COOP/COEP
  response headers on the hosting page.
- **Pure JavaScript this pass.** No WebGL, no WebGPU, no WASM. GPU rendering is a planned
  later enhancement and `src/render/renderer.js` is the seam it will use, but nothing may
  depend on it now.
- **Browser-clean and Node-testable.** No DOM, `self`, `window`, or `importScripts` at
  module top level in anything under `src/` except `src/render/*` and `src/worker/*`. The
  decoder core must be loadable and testable in plain Node.
- **No em-dashes or en-dashes** in code, comments, docs, or commit messages. ASCII hyphen
  only. This is a workspace-wide rule.

## Correctness

`docs/conformance-checklist.md` is the authoritative list of MPEG-2 traps, most of which
produce *silently* wrong pixels rather than obvious breakage. Before implementing any
bitstream-facing function, read the checklist section for it. Every checklist item that
applies to a file should have a corresponding unit test.

Most pure-JS prior art is MPEG-1. MPEG-1 habits are actively wrong here: the escape coding
differs, the dequant formulas differ, MPEG-2 has mismatch control instead of oddification,
and the chroma motion vector rounding differs. Do not port MPEG-1 logic.

## Testing

- `npm test` runs everything. Node's built-in test runner, no framework.
- Fixtures are downloaded or generated, never committed. `npm run fixtures` builds them.
- Everything except the IDCT is bit-exact specified, so assert it exactly. Structural
  facts (frame count, display order, picture types, dimensions) get no tolerance.
- The IDCT is the one component allowed to differ from another conforming decoder. It is
  pinned by the IEEE 1180 accuracy criteria, not by matching any particular decoder.
- Whole-stream pixel comparison against ffmpeg uses tolerances tight enough that only IDCT
  variance fits inside them. **PSNR slope over a long P chain is the load-bearing check**:
  permissible variance is flat, a real bug declines.
- **Coverage is asserted, not assumed.** `SliceDecoder` carries counters for the coding
  tools that only downloaded fixtures can reach, and `test/conformance/field-pictures.test.js`
  requires the corpus to reach each one. A fixture that silently fails to download must
  become a test failure, never a quietly untested branch. Add a counter when you add a path
  no generated stream can exercise.
- **Reference extraction passes `-vsync 0`.** Without it ffmpeg duplicates any picture with
  `repeat_first_field` and every comparison after the first repeat is off by one. See the
  end of `docs/conformance-checklist.md`; it cost real debugging time once already.

## Style

- 4-space indent, `'use strict'` semantics via ES modules.
- Prefer explicit typed arrays over plain arrays in any per-macroblock or per-block path.
- **Zero steady-state allocation** in the decode hot path. Preallocate in constructors;
  declare every field up front; never `delete`; never add properties after construction.
- Use `>>>` when working with the bit accumulator. `<<` on a value with bit 31 set produces
  a negative number and poisons every later shift.
- Comment *why*, especially where the code looks wrong but matches the spec (for example
  `(x / 32) | 0` instead of `>> 5`, which is deliberate and load-bearing).

## Layout

`src/` decoder core and renderers, `test/unit` + `test/conformance`, `tools/` dev-time
scripts (ffmpeg/DICOM/fixture wrangling), `demo/` a drop-a-file browser page,
`docs/` the conformance checklist and design notes.
