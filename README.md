# Mpeg2Js

A pure-JavaScript MPEG-2 video decoder for the browser. Zero runtime dependencies, no
server, no WASM, no GPU.

## Why this exists

No browser can decode MPEG-2. There is no `<video>` codec for it, and WebCodecs
`VideoDecoder` exposes no MPEG-2 codec string. If you have MPEG-2 bytes and cannot
transcode them server-side, decoding them in JavaScript is the only option.

The immediate driver is DICOM, which defines MPEG-2 as a transfer syntax that real imaging
modalities emit. This library is standalone though, and knows nothing about DICOM.

| DICOM PS3.5 | Format | Transfer syntax UID | State |
|---|---|---|---|
| 8.2.5 | MPEG2 Main Profile / Main Level | `1.2.840.10008.1.2.4.100`, `.100.1` | supported |
| 8.2.6 | MPEG2 Main Profile / High Level | `1.2.840.10008.1.2.4.101`, `.101.1` | supported |

Both sections say the container "is not constrained" and name MPEG-2 TS, PS, ES, PES and MP4
as examples. TS, PS and ES are handled; **MP4 and bare PES are not** and are rejected as
unrecognised.

## Status

Feature complete for Main Profile at every level it defines: Low, Main, High 1440 and High.
See `docs/conformance-checklist.md` for the correctness rules it is implemented against.

Elementary, program and transport stream input; intra, predicted and bidirectional
decoding; the full interlaced tool set (field pictures, field DCT, field and 16x8 motion,
dual prime, concealment motion vectors); canvas rendering; playback and random access by
frame index.

| Milestone | Scope | State |
|---|---|---|
| M0 | Repo, test harness, fixtures | done |
| M1 | Bitreader, headers, PS demux, GOP index | done |
| M2 | Intra decode (I-frames) | done |
| M3 | P-frames | done |
| M4 | B-frames, reorder, flush | done |
| M5 | Rendering, player, seek | done |
| M6 | Full MP@ML | done |
| M7 | Transport Stream | done |
| M8 | Performance pass | done; SD 5.2x real time, 1080i 1.2x |
| M9 | MP@HL (DICOM 8.2.6) | done |
| M10 | Off-thread decoding | done |

### Measured conformance

Every decodable fixture in the corpus, compared against ffmpeg. Max abs error is per sample
across all three planes. The IDCT is deliberately not bit-exact specified, so a few units of
difference is permitted and expected; the PSNR slope is the check that discriminates,
because permissible transform variance is flat while a real arithmetic bug declines.

| Stream | What it covers | Max err | Worst PSNR | Slope |
|---|---|---|---|---|
| 3 real DICOM clips | the actual product content | 3 | 65.1 dB | -0.03 |
| `sony-ct3.bs` | field and frame pictures mixed, both field orders, I+P pairing, B.15, alternate scan, non-linear quant | 2 | 63.9 dB | -0.07 |
| `mpeg2_field_encoding.ts` | dual prime, 16x8 motion, transport stream | 4 | 60.1 dB | -0.02 |
| `t.mpg` | field pictures in a program stream | 2 | 63.6 dB | -0.01 |
| `gen-long-p-chain.m2v` | 300-frame P chain, the drift test | 4 | 56.3 dB | -0.19 |
| `gen-interlaced.m2v` | field DCT and field motion in frame pictures | 3 | 59.7 dB | +0.04 |
| `gen-hl-1080i.m2v` | MP@HL 1920x1080 interlaced at 29.97 | 3 | 70.6 dB | +0.01 |
| `gen-hl-1080p.m2v` | MP@HL 1920x1080 progressive at 25 | 3 | 70.7 dB | -0.02 |
| `gen-hl-720p60.m2v` | MP@HL 1280x720 at 60 | 3 | 69.2 dB | +0.01 |
| 8 other generated streams | B.15, alternate scan, non-linear quant, cropping, all three containers | 3 | 61.5 dB | flat |
| 4 downloaded streams | DVD VOB stills, matrixbench, mm-short, tcela-6 | 2 | 61.6 dB | flat |

Out-of-scope input is rejected with a typed error naming the reason rather than mis-decoded:
`hhi_burst_422_short.bits` and `xdcam8mp2-1s_small.ts` (4:2:2).

`resolutionchange.mpg` decodes but is not in the table: it changes frame size from 1920x1080
to 1280x720 part way through, so ffmpeg conforms its raw output to one size and a whole-stream
pixel comparison compares different pictures to each other. It is asserted structurally
instead, in `test/conformance/high-level.test.js`.

**One gap worth stating plainly.** Dual prime inside a *frame* picture has no fixture. The
corpus contains dual prime only in field pictures, and no encoder available here can produce
the frame variant, so that branch is written from the specification and shares its verified
arithmetic but is not itself exercised.
`test/conformance/field-pictures.test.js` asserts the gap explicitly, so it stays visible
rather than being mistaken for coverage.

### Measured performance

All rows measured in one sitting, because they are not comparable otherwise: the same build on
the same file measured 23.6 ms/frame one day and 47.7 the next, on a machine sitting at base
clock instead of turbo. Treat the ratios as the durable result and the absolute numbers as
"this laptop, that afternoon".

| Content | Decode | YUV to RGBA | Total | Real time |
|---|---|---|---|---|
| 720x480 at 29.97 (the DICOM content) | 5.15 ms | 1.29 ms | 6.44 ms | **5.2x** |
| 1280x720 at 60 | 8.67 ms | 3.16 ms | 11.82 ms | **1.4x** |
| 1920x1080 at 29.97 | 19.42 ms | 7.36 ms | 26.79 ms | **1.2x** |

Every format DICOM PS3.5 8.2.6 permits decodes faster than real time, HD included, though 1080i
does so with only about 20% to spare and will not on a slower or busier machine.

**An earlier version of this section said the opposite** - that HD could not reach real time and
that "no amount of tuning inside the current design will change that". That was wrong twice
over. The measurement behind it was taken with the CPU pinned at base clock, and the tuning it
ruled out turned out to be worth 15-21%. It is left recorded here because it is the exact
mistake the measurement notes in `CLAUDE.md` exist to prevent.

Where the decode time goes, profiled on 1080i before the transform was rewritten: **IDCT 38%**,
motion compensation 19%, colour conversion 16%, coefficient decoding 12%.

Ablation inside the IDCT put multiplies at 47% of it, scaling at 29%, saturation at 21%. So the
transform now runs as an even/odd butterfly, 22 multiplies per pass against 64, which measured:

| | Decode | Total |
|---|---|---|
| 1920x1080 | -18.6% | -14.6% |
| 720x480 (DICOM) | -24.6% | -21.1% |

against a 0.6% noise floor, with the transform alone 33-36% faster on 60,000 captured blocks.

**The rewrite is bit-identical, not merely accurate.** The decomposition regroups a sum of
integer products and takes its constants from the basis matrix rather than re-rounding cosines,
so every fixture decodes to the same bytes as before, hash comparison still works, and IEEE
1180 conformance carries over rather than needing to be re-established. `test/unit/idct.test.js`
checks that against a direct matrix multiply rather than taking the argument on trust.

Two shortcuts that looked obvious and were not worth having are documented in
`docs/conformance-checklist.md`: the DC-only fast path fires on under 1% of blocks, and cutting
the multiply count threefold for the commonest block shape moved whole-stream decoding by about
1%. Mismatch control is the reason for both.

Off the main thread, decoding is no faster but a stalled decode stops being a frozen page.
Measured in a browser on a 1080i clip, dragging the scrub bar across the stream:

| | Worst main-thread stall |
|---|---|
| Main thread | 672 ms |
| Worker | 47 ms |

## Intended API

```js
import { Mpeg2Player } from './src/index.js';

const player = new Mpeg2Player(canvas, { loop: true });
await player.load(arrayBufferOrUrl);

// streaming playback
player.play();
player.pause();
player.stepForward();

// random access by frame index; resolves once the frame is drawn
await player.renderFrame(42, canvas);

// export is caller-side, so the library never holds a whole clip in memory
const blob = await new Promise(r => canvas.toBlob(r, 'image/jpeg', 0.85));
```

Pass `{ useWorker: true }` to decode off the main thread. It does not decode any faster, but a
group of pictures at HD takes around half a second and that is half a second the page is
otherwise frozen for. It changes one part of the contract: `getFrame` stays synchronous and so
returns only what is already cached, and anything else is reached through `await
player.prefetch(n)` or `await player.renderFrame(n)`. `player.worker` is null when the option
was off or the environment has no `Worker`, so falling back needs no feature test of your own.

The worker is a module worker, so it needs to be served over http rather than opened from
`file://`.

Ascending sequential access reuses decoder state, so exporting every frame is O(n). Random
seeks decode from the nearest preceding I-frame, which for a typical 15-frame GOP costs up
to ~14 extra frame decodes.

### Decoding happens in group-sized batches

Worth knowing before you tune anything, because it explains what playback looks like.

MPEG-2 has no per-frame random access, so the player never decodes a single frame: reaching
frame *n* decodes the whole group of pictures containing it. Three things follow.

- **The cache holds one group.** Each decode clears it first, so there is no history and
  crossing a boundary in either direction costs a full group: roughly 150 ms at SD, 550 ms at
  1080i. Stepping back one frame across a boundary re-decodes twelve.
- **Playback follows the wall clock, not the decoder.** The player asks for the frame that
  should be showing by now, so a decoder that cannot keep up drops frames instead of running
  slow. That is what a video player should do, and it is why sub-real-time content looks jumpy
  rather than merely slow. With a worker the previous frame stays on screen during a group
  decode, so it reads as freeze-then-jump.
- **Nothing is decoded ahead.** Prefetching happens when a frame is wanted, so a group boundary
  always costs full price rather than being hidden behind the frames before it.

Smooth HD playback therefore wants a caller-side cache rather than a faster decoder. Which
leads to the one rule that will bite you:

### Frames are borrowed, not owned

**Do not keep a frame past the next decode.** On the main thread frames come from a pool and
are recycled; with a worker they are transferred buffers that get handed back and *detached*.
A reference held across a group boundary silently becomes another frame's pixels, or a
zero-length buffer. Copy the planes, or convert to RGBA or an encoded still, before storing
anything.

Sizes for a 358-frame 720x480 clip, which is why the library does not cache for you:

| Kept as | Size |
|---|---|
| YUV 4:2:0 | 177 MB |
| RGBA | 472 MB |
| JPEG stills | ~18 MB |

At 1080i a frame is about 3.1 MB of YUV, so a 300-frame clip is ~930 MB raw. Encode as you go.

## Supported

- MPEG-2 video, ISO/IEC 13818-2 / ITU-T H.262, **Main and Simple Profile**, 4:2:0, at every
  level: Low, Main, High 1440 and High.
- Progressive and interlaced: frame pictures, field pictures, field and 16x8 motion
  compensation, dual-prime, alternate scan, concealment motion vectors.
- Containers, auto-detected: raw elementary stream, Program Stream (pack/PES), Transport
  Stream (188 / 192 / 204 byte).
- Mid-stream changes of frame size: the pool is rebuilt and the new size is announced through
  `onSequence`.

## Not supported

- 4:2:2 and 4:4:4 chroma, High and scalable *profiles*. These are detected and rejected with
  a typed error rather than decoded into garbage. Note that High *Level* is supported; it is
  the High *Profile* that is not.
- MP4 and bare PES containers, both of which DICOM PS3.5 8.2.5 and 8.2.6 permit.
- Frames larger than 4096 samples in either direction. This is a memory guard rather than a
  conformance limit, and sits far above any frame an MPEG-2 level allows.
- Audio. Program and Transport streams have their non-video streams discarded.
- Image encoding. Render to a canvas and use `canvas.toBlob()`.
- MPEG-1 video. The formats differ in ways that matter (escape coding, dequantisation,
  mismatch control, chroma vector rounding), and this decoder implements MPEG-2.

Inspect what the parser sees for any stream:

```
node tools/trace.mjs test/fixtures/some-stream.mpg --frames 20
```

## Building a distributable

```
npm run build          # write dist/
npm run build:verify   # build, then check it against the modules
```

Two files, both self-contained:

| File | What |
|---|---|
| `dist/mpeg2js.js` | the library, an ES module exporting exactly what `src/index.js` does |
| `dist/mpeg2js.worker.js` | the worker, loaded by the library from beside it |

**Keep them in the same directory and nothing needs configuring.** The library resolves the
worker against its own `import.meta.url`, so a sibling file is found on its own. If they have
to live apart, pass the location through:

```js
const player = new Mpeg2Player(canvas, {
    useWorker: true,
    workerUrl: '/assets/mpeg2js.worker.js',
});
```

The worker is a second file rather than an inlined `Blob` because inlining means embedding a
whole second copy of the decoder as a string. Two files that ship together are cheaper and
easier to read.

There is no bundler dependency; `tools/build.mjs` does the flattening, which is affordable
because the source deliberately sticks to static named imports and named exports. That is a
transform, though, and a transform that is 99% right yields a library that decodes almost
everything correctly - a far worse outcome than a build error. So `npm run build:verify`
decodes **every fixture through both the modules and the bundle and compares the pixels**,
rather than inspecting the output and calling it plausible. `test/unit/bundle.test.js` builds
into a temporary directory and covers the bundling-specific failures on every `npm test`, with
no prior build needed.

`dist/` is generated and not committed.

`demo/bundled.html` is the demo running against the distributable rather than the modules, so
the thing being shipped can be exercised in a browser. It is the same page as `demo/index.html`
apart from the import, and it needs the build to have been run. Serve both over http: a module
worker cannot be loaded from a `file://` page.

## Development

Requires Node 20+. ffmpeg and dcmtk are needed only to build test fixtures.

```
npm run fixtures     # download + generate + extract test streams
npm test             # unit + conformance
npm run build        # dist/mpeg2js.js and dist/mpeg2js.worker.js
```

Fixtures are never committed. See `test/fixtures/README.md`.

## Licensing

Everything under `src/` is original code written from the published format specification,
with zero runtime dependencies and no third-party source. There is nothing to attribute and
no copyleft exposure, so the library is free to use in a commercial product. See
`docs/licensing.md` for the full position, including why the IDCT is derived from the
mathematics rather than matched to an existing decoder.

## How correctness is established

Every part of an MPEG-2 decoder except the IDCT is bit-exact specified, and the tests are
built to exploit that split:

- The **IDCT** is pinned by the IEEE 1180 accuracy criteria - a hard pass/fail needing no
  bitstream. It is the only component allowed to differ from another conforming decoder.
- **Whole-stream decoding** is compared against ffmpeg within tolerances tight enough that
  only IDCT variance fits inside them.
- **Drift** is caught by PSNR slope across a long P chain. Permissible IDCT variance gives a
  flat line; a real bug in mismatch control, dequantisation rounding or chroma vector
  rounding gives a declining one. Slope distinguishes "allowed to differ" from "wrong" in a
  way a fixed threshold cannot.
- **Structure** - frame count, display order, picture types, dimensions - is asserted
  against ffprobe with no tolerance at all.
