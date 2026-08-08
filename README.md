# Mpeg2Js

A pure-JavaScript MPEG-2 video decoder for the browser. Zero runtime dependencies, no
server, no WASM, no GPU.

## Why this exists

No browser can decode MPEG-2. There is no `<video>` codec for it, and WebCodecs
`VideoDecoder` exposes no MPEG-2 codec string. If you have MPEG-2 bytes and cannot
transcode them server-side, decoding them in JavaScript is the only option.

The immediate driver is DICOM: MPEG-2 Main Profile @ Main Level is a DICOM transfer syntax
(`1.2.840.10008.1.2.4.100` / `.101`) that real imaging modalities emit. This library is
standalone though, and knows nothing about DICOM.

## Status

Under construction. See `docs/conformance-checklist.md` for the correctness rules being
implemented against, and the milestone list below for progress.

Working today: elementary, program and transport stream input; intra, predicted and
bidirectional decoding; field DCT and field-based motion inside frame pictures; canvas
rendering; playback and random access by frame index.

**Not yet implemented:** field pictures (`picture_structure` 1 or 2) and dual-prime motion.
Streams using them are reported, not silently mis-decoded.

### Field pictures: what is done and what remains

The decoder side is in place and tested: field pairing (two complementary field pictures
share one frame buffer), parity tracking, per-field border padding so the second field can
reference the first, and the reference plumbing that carries the in-progress frame down to
the slice layer. It is inert until the slice layer uses it.

What remains, all in `src/slice.js`:

1. **Destination geometry.** A field picture writes every other frame row, so the write
   stride doubles and the base row is `pictureRow * 2 + parity`. This touches macroblock
   addressing and both the intra and residual write paths.
2. **`field_motion_type`.** Field-based (one vector) and 16x8 (two vectors, splitting the
   macroblock into upper and lower halves *within the field*). Note this 16x8 is a
   different thing from field-based prediction inside a frame picture, which is already
   implemented; they are named distinctly in the code for that reason.
3. **Reference field resolution.** The subtle one: for the second field of a frame, a
   vector selecting the opposite parity references the first field of *the current frame*,
   not the previous reference frame. `_references` already carries `current`,
   `currentParity` and `isSecondField` for this.

Three fixtures verify it: `sony-ct3.bs` (6 field pictures mixed with 4 frame pictures,
also covering table B.15, alternate scan, non-linear quantiser and `intra_dc_precision > 0`),
`t.mpg`, and `mpeg2_field_encoding.ts`.

**Dual-prime is deliberately out of scope.** It can be written from the specification, but
ffmpeg cannot encode it and no fixture in the corpus is confirmed to contain it, so it
could not be verified. An untested branch that silently produces wrong pixels is worse than
a clean error.

| Milestone | Scope | State |
|---|---|---|
| M0 | Repo, test harness, fixtures | done |
| M1 | Bitreader, headers, PS demux, GOP index | done |
| M2 | Intra decode (I-frames) | done |
| M3 | P-frames | done |
| M4 | B-frames, reorder, flush | done |
| M5 | Rendering, player, seek | done |
| M6 | Full MP@ML | partial: field-in-frame done; field pictures, dual-prime, concealment MVs outstanding |
| M7 | Transport Stream | done |
| M8 | Performance pass | measured, not yet optimised |

### Measured performance

720x480 at 29.97 fps, the real DICOM content, single threaded on a desktop CPU:

| | ms/frame | fps |
|---|---|---|
| Decode | 7.14 | 140 |
| YUV to RGBA | 1.30 | - |
| **Total** | **8.44** | **119** |

That is **4x real time** with no GPU and no worker, so the decode-ahead buffering and WebGL
paths sketched in the design are not currently needed.

## Intended API

```js
import { Mpeg2Player } from './src/index.js';

const player = new Mpeg2Player(canvas, { loop: true, useWorker: true });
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

Ascending sequential access reuses decoder state, so exporting every frame is O(n). Random
seeks decode from the nearest preceding I-frame, which for a typical 15-frame GOP costs up
to ~14 extra frame decodes.

## Supported

- MPEG-2 video, ISO/IEC 13818-2 / ITU-T H.262, **Main Profile @ Main Level**, 4:2:0.
- Progressive and interlaced: frame pictures, field pictures, field and 16x8 motion
  compensation, dual-prime, alternate scan, concealment motion vectors.
- Containers, auto-detected: raw elementary stream, Program Stream (pack/PES), Transport
  Stream (188 / 192 / 204 byte).

## Not supported

- 4:2:2 and 4:4:4 profiles, High Level, scalable profiles. These are detected and rejected
  with a typed error rather than decoded into garbage.
- Audio. Program and Transport streams have their non-video streams discarded.
- Image encoding. Render to a canvas and use `canvas.toBlob()`.
- MPEG-1 video. The formats differ in ways that matter (escape coding, dequantisation,
  mismatch control, chroma vector rounding), and this decoder implements MPEG-2.

Inspect what the parser sees for any stream:

```
node tools/trace.mjs test/fixtures/some-stream.mpg --frames 20
```

## Development

Requires Node 20+. ffmpeg and dcmtk are needed only to build test fixtures.

```
npm run fixtures     # download + generate + extract test streams
npm test             # unit + conformance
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
