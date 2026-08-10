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
  decoder core must be loadable and testable in plain Node. `src/worker/decoder.worker.js` is
  the only file that touches `self`, and it is deliberately two lines of plumbing over
  `session.js`, which holds the logic and runs under plain Node.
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

## Measuring performance

Absolute timings on this machine are not comparable across sessions: the same build on the
same file measured 23.6 ms/frame one day and 47.7 the next, purely because the CPU was at base
clock rather than turbo. Anything under about 5% is unreadable without care. Three specific
traps, all of which produced confident wrong answers here before being caught:

- **Two builds in one process are not a fair comparison.** With identical code on both sides,
  the second module loaded ran 2.6-3.0% slower every time. Use one process per measurement.
- **The machine warms up.** Eight successive runs of one build fell from 49 to 42 ms, so a
  minimum statistic simply reports whichever build ran last. Interleave ABBA and discard the
  first passes; `scratchpad` holds `ab.ps1` and `bench1.mjs` doing exactly that.
- **Verify the calibration.** Run the harness with the same build on both sides first. If that
  does not read close to 0%, the harness is measuring itself.

Prefer measuring a component directly over inferring it from a whole-stream number. The IDCT
changes that looked like nothing at stream level were 3-14% when timed on captured blocks. When
a component looks expensive, ablate it before rewriting it: deliberately breaking the IDCT's
scaling, saturation and multiplies in turn split its cost 29 / 21 / 47, which is what justified
rewriting the transform rather than tuning around it.

**Do not conclude "this cannot be made faster" from a throttled measurement.** That was written
into the README once, on numbers taken at base clock, and the change it ruled out turned out to
be worth 15-21%. Check `CurrentClockSpeed` against `MaxClockSpeed` before drawing a conclusion
that closes off work.

## Style

- 4-space indent, `'use strict'` semantics via ES modules.
- Prefer explicit typed arrays over plain arrays in any per-macroblock or per-block path.
- **Zero steady-state allocation** in the decode hot path. Preallocate in constructors;
  declare every field up front; never `delete`; never add properties after construction.
- Use `>>>` when working with the bit accumulator. `<<` on a value with bit 31 set produces
  a negative number and poisons every later shift.
- Comment *why*, especially where the code looks wrong but matches the spec (for example
  `(x / 32) | 0` instead of `>> 5`, which is deliberate and load-bearing).

## Building

`tools/build.mjs` flattens `src/` into `dist/mpeg2js.js` plus `dist/mpeg2js.worker.js`. There
is no bundler dependency, which is only affordable because the source keeps to a shape the
transform can handle: **static named imports and named exports, no default exports, no star
imports, no dynamic import.** Anything else throws at build time rather than being quietly
dropped from the bundle, but the rule is worth keeping in mind before writing a new module.

The library finds its worker through `import.meta.url`, so the two files must ship in the same
directory unless the caller passes `workerUrl`. `tools/build.mjs` rewrites that one filename
and fails the build if it does not find exactly one reference to rewrite.

Never trust a bundle by reading it. `npm run build:verify` decodes the whole corpus through
both the modules and the bundle and compares pixels, which is what actually catches a module
dropped from the graph.

## Layout

`src/` decoder core and renderers, `test/unit` + `test/conformance`, `tools/` dev-time
scripts (ffmpeg/DICOM/fixture wrangling), `demo/` a drop-a-file browser page,
`docs/` the conformance checklist and design notes.
