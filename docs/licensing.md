# Licensing and provenance

**Requirement: the shipped library must be free of any encumbrance against use in a
commercial product.**

## Position

Everything under `src/` is original code written against the published format
specification, ISO/IEC 13818-2 (equivalently ITU-T H.262). No third-party source is
copied, ported, adapted, or transliterated into it.

Consequences:

- **No attribution requirements.** There is no third-party notice to reproduce, no NOTICE
  file to ship, and no license text that must accompany binaries or bundles.
- **No copyleft exposure.** Nothing in `src/` derives from GPL or LGPL code, so there is no
  relinking obligation and no source-disclosure trigger.
- **Zero runtime dependencies.** `package.json` has no runtime `dependencies`, so no
  transitive licenses enter the build. Keep it that way.

## The decision this forced

The original test plan proposed making `src/idct-reference.js` match the integer arithmetic
of ffmpeg's `-idct simple`, so that decoded output would be byte-identical to ffmpeg's and
pixel tests could assert hash equality instead of tolerances. That was the strongest
available test oracle.

**It was rejected on licensing grounds.** libavcodec is LGPL (parts GPL). Reproducing its
IDCT arithmetic in this library - whether by porting the code or by reimplementing it from
reading the source so as to match it bit for bit - risks producing a derivative work of
LGPL code, and LGPL is genuinely awkward for a JavaScript library that gets bundled into an
application.

The IDCT here is therefore derived from the mathematical definition of the inverse discrete
cosine transform, which is public mathematics and not anybody's intellectual property.

**What that costs:** exact equality against ffmpeg is no longer achievable, because
ISO/IEC 13818-2 deliberately does not specify a bit-exact IDCT. Conformance is defined by
the IEEE 1180 accuracy criteria instead, and two conforming decoders may legitimately
differ by a small amount per sample.

**What replaces it** (see `README.md` and the conformance tests):

1. **IEEE 1180 accuracy conformance** for the IDCT itself. A hard pass/fail, requiring no
   bitstream, that pins down the only non-bit-exact component in the decoder.
2. **Tolerance comparison** against ffmpeg output for whole-stream decoding, with limits
   tight enough that only IDCT variance can fit inside them.
3. **PSNR slope across a long P chain.** This is the important one. Permissible IDCT
   variance produces a flat error line; a real bug - mismatch control, dequantisation
   rounding, chroma vector rounding - produces a monotonically declining one. Slope
   separates "allowed to differ" from "actually wrong" in a way no fixed threshold can.

Everything in the decoder other than the IDCT *is* bit-exact specified, so those parts are
still pinned down exactly by the structural and unit tests.

## Format tables

The coefficient VLC tables, quantiser matrices, scan orders and quantiser scale tables are
normative technical data from the format specification: the values required for any decoder
to interoperate. They are implemented here from the specification, as every independent
implementation of a published standard does. No third party's expression of them is copied.

## Patents

The MPEG-2 patent pool has expired. The last patents in MPEG LA's MPEG-2 program lapsed and
the licensing program was wound down; MPEG-2 decoding is no longer patent-encumbered in the
jurisdictions that pool covered.

This is background, not legal advice. Confirm independently if the product's risk posture
requires it.

## Test harness

`tools/` and `test/` are development-only and are not part of the shipped library. They may
invoke external programs such as ffmpeg and dcmtk **as separate processes** to build
fixtures and reference output. Invoking a program is not linking to it, so ffmpeg's license
does not reach this library. No ffmpeg code is included or derived from.

Test fixtures downloaded from public sample archives are not redistributed: they are
fetched by script into a gitignored directory. See `test/fixtures/README.md`.

## Rule for future changes

Before adding anything to `src/`, confirm it is either original work or under a permissive
license with no attribution burden that conflicts with the requirement above. If in doubt,
write it from the specification. Record the decision here.
