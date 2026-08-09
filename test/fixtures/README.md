# Test fixtures

Nothing in this directory is committed. Everything here is built by scripts:

```
npm run fixtures          # all three steps below
npm run fixtures:dicom    # extract MPEG-2 from real DICOM files
npm run fixtures:fetch    # download public conformance samples
npm run fixtures:gen      # generate targeted streams with ffmpeg
```

Inspect what a stream actually contains, rather than trusting its name:

```
node tools/scan-stream.mjs test/fixtures/gen-ipb.m2v
```

`scan-stream.mjs` needs a raw elementary stream. Demux containers first:

```
ffmpeg -i input.ts -c:v copy -f mpeg2video output.m2v
```

## The three sources, and why all three are needed

**Real DICOM content** (`*.mpg`, extracted by `tools/dicom-extract.mjs`) is the actual
target. 720x480, 29.97 fps, MP@ML, IPB GOPs, custom intra quantiser matrices, all frame
pictures. If these decode correctly the library does its job. Note that DICOM
`NumberOfFrames` overcounts the coded picture count in all three files (by 1, 1 and 2), so
frame indexing must come from the decoder, never from the DICOM tag.

**Downloaded samples** (`tools/fetch-samples.mjs`) cover what ffmpeg cannot encode. This is
the important one: ffmpeg's MPEG-2 encoder cannot emit **field pictures**, **dual-prime
motion**, or **concealment motion vectors** at any settings. Without downloaded streams,
those code paths are unverifiable.

`mpeg2_field_encoding.ts` is the single most valuable fixture in the corpus. Measured
contents: 62 field pictures (31 top, 31 bottom), `intra_vlc_format=1`, `alternate_scan=1`,
`q_scale_type=1`, `intra_dc_precision=2`, `frame_pred_frame_dct=0`, quant matrix
extensions, f_codes 5 and 7, and once the decoder got far enough to count them, 25 033
16x8 macroblocks and 1 892 **dual prime** macroblocks. It exercises six of the hardest
coding tools at once.

`sony-ct3.bs` is the other one worth keeping. It mixes field pictures and frame pictures
inside a single sequence, puts the bottom field first in some pairs and the top field
first in others, and pairs an I field with a P field so the second field must predict from
its own frame rather than the previous one. It also carries a `quant_matrix_extension`,
which is what caught the stale-chroma-matrix defect.

`hhi_burst_422_short.bits` is a **must-fail** fixture: it is 4:2:2, which is out of scope,
and the decoder is expected to reject it with a typed error rather than decode garbage.

**Generated streams** (`tools/gen-fixtures.mjs`) isolate one coding tool each, at 160x112,
so a failure says *which* tool broke. Real streams exercise everything at once and make
regressions illegible.

## Coverage

Coverage is asserted, not assumed. `SliceDecoder` carries counters for the interlaced
paths and `test/conformance/field-pictures.test.js` requires the corpus to reach each one,
so a fixture that silently fails to download degrades into a test failure rather than into
false confidence.

| Fixture | Field MBs | 16x8 | Dual prime |
|---|---|---|---|
| `mpeg2_field_encoding.ts` | 43 328 | 25 033 | 1 892 |
| `sony-ct3.bs` | 2 687 | 1 700 | - |
| `t.mpg` | 106 558 | - | - |

Concealment motion vectors are covered by `tcela-6.bits`.

`gen-closed-gop-leading-b.m2v` is encoded open and then has `closed_gop` patched on in
every group header, because ffmpeg will not produce the shape that matters. Its own
`+cgop` moves the B pictures after the I picture in display order too, so no *leading* B
pictures survive. Real encoders emit the other combination, and it is the one that breaks
seeking. See "Known gaps" for what the patched fixture can and cannot prove.

## Known gaps

- **Dual prime inside a frame picture** is reached by nothing. All dual prime in the corpus
  is in field pictures, and ffmpeg cannot encode the frame variant. The branch shares its
  arithmetic with the verified field path, but is not itself exercised.
- **A truthful closed group with leading B pictures.** `gen-closed-gop-leading-b.m2v`
  claims `closed_gop=1` but its leading B pictures still use forward prediction, because
  only the flag was patched. That is enough to catch a decoder which treats the flag as
  permission to decode them: it errors instead of dropping them, and the test asserts on
  that. It is *not* enough to reproduce the full symptom. Where a stream's closed groups are
  truthful, the leading B pictures decode in silence and shift the frame mapping after a
  seek with no error at all. Reproducing that needs a real encoder's output; it was found
  on a game capture that could not be added here.
- `test422.m2v` did not download. Redundant: `hhi_burst_422_short.bits` covers the same
  must-fail 4:2:2 case.

## Comparing against ffmpeg

`tools/compare.mjs` passes `-vsync 0`, and it must. Without it ffmpeg conforms rawvideo
output to a constant frame rate and **duplicates** any picture carrying
`repeat_first_field`, so the reference holds more frames than the stream codes and every
comparison after the first repeat is off by one. `sony-ct3.bs` sets the flag on three of
its seven frames. The symptom is a decoder that looks correct for two frames and then
catastrophically wrong, which imitates a reference-management bug closely enough to send
you looking in entirely the wrong place.

Downloads are occasionally flaky. `fetch-samples.mjs` skips files it already has, so simply
run it again to retry only the failures.
