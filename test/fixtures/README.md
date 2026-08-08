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
extensions, f_codes 5 and 7. It exercises five of the hardest coding tools at once.

`hhi_burst_422_short.bits` is a **must-fail** fixture: it is 4:2:2, which is out of scope,
and the decoder is expected to reject it with a typed error rather than decode garbage.

**Generated streams** (`tools/gen-fixtures.mjs`) isolate one coding tool each, at 160x112,
so a failure says *which* tool broke. Real streams exercise everything at once and make
regressions illegible.

## Known gaps

- **Dual-prime motion** is not confirmed present in any fixture. `mpeg2_field_encoding.ts`
  is Simple Profile (I and P only), and dual-prime cannot be detected without decoding
  macroblock headers, which `scan-stream.mjs` deliberately does not do. Confirm coverage
  during M6 rather than assuming it.
- **Concealment motion vectors** are not confirmed present in any fixture.
- `test422.m2v` did not download. Redundant: `hhi_burst_422_short.bits` covers the same
  must-fail 4:2:2 case.

Downloads are occasionally flaky. `fetch-samples.mjs` skips files it already has, so simply
run it again to retry only the failures.
