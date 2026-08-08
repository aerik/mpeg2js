# MPEG-2 conformance checklist

Working notes for implementing ISO/IEC 13818-2 (ITU-T H.262). Read the relevant section
before writing any bitstream-facing function, and add a unit test for each item that
applies to it.

**The organising principle:** almost every arithmetic detail in an MPEG-2 decoder is
bit-exact specified. The IDCT is the only exception. So any pixel difference against a
reference decoder that is not attributable to the IDCT is a bug, and the test strategy is
built to exploit that (see `README.md`).

**The recurring hazard:** most pure-JS decoder prior art is MPEG-1. MPEG-1 habits are
actively wrong here. The items marked **SILENT** below produce output that looks plausible
- slightly noisy, slightly soft, slightly drifting - rather than obviously broken. Those
are the expensive ones, because they pass a visual check.

---

## 1. Bitstream layer

- A start code is `00 00 01` followed by one byte. Any number of zero bytes may precede it
  as stuffing, so the scanner must tolerate arbitrary zero runs.
- MPEG-2 has **no emulation prevention bytes**. Unlike H.264, nothing is inserted to stop
  payload data resembling a start code; the encoder simply guarantees it cannot occur. Do
  not add unescaping logic.
- Slice start codes occupy `01` through `AF`. The value carries the slice's vertical
  position, so it is data, not just a marker.
- Keep the bit accumulator in a local variable and use `>>>` throughout. `<<` on a value
  with bit 31 set yields a negative number, and every subsequent shift is then wrong.

## 2. Sequence layer

- `horizontal_size` and `vertical_size` combine the 12-bit header value with a 2-bit
  extension from the sequence extension. MPEG-1 has no extension bits.
- **SILENT.** Quantiser matrices are transmitted in **default zigzag order, always**, even
  when `alternate_scan=1`. De-zigzag them with the default scan at load time. Using the
  alternate scan to load the matrix causes a mild, uniform, entirely plausible-looking
  quality loss.
- **SILENT.** `load_intra_quantiser_matrix=0` in a *sequence header* means **revert to the
  default matrix**, not "keep the current one". The same flag in `quant_matrix_extension`
  means the opposite: no change. A stream that loads a custom matrix in one sequence header
  and omits it in the next will decode with subtly wrong contrast from then on.
- The default non-intra matrix is uniform (all 16), so its scan order does not matter. The
  default intra matrix is not uniform, so its order does.
- **The aspect ratio field means something different from MPEG-1.** In MPEG-2 it encodes a
  *display* aspect ratio; in MPEG-1 the same field was a *pixel* aspect ratio. Reusing the
  MPEG-1 interpretation gives wrong display geometry.
- Reject `chroma_format` other than 4:2:0 with a typed error. 4:2:2 and 4:4:4 are out of
  scope and must not be decoded into garbage.

## 3. Picture layer

- **The picture header's `forward_f_code`, `backward_f_code` and `full_pel_*_vector` fields
  are MPEG-1 legacy and must be ignored.** The real f_codes come from
  `picture_coding_extension`. A conformant MPEG-2 stream sets the legacy header codes to 7.
  Using them decodes every motion vector wrong.
- MPEG-2 has no full-pel motion vectors. All vectors are half-pel.
- `q_scale_type`, `intra_vlc_format`, `alternate_scan` and `intra_dc_precision` are
  **per picture**, not per sequence. Caching them on sequence state is a bug that only
  appears when an encoder varies them mid-stream.
- **`frame_pred_frame_dct=1` means `dct_type` and `frame_motion_type` are absent from the
  bitstream.** Reading them unconditionally desynchronises the entire picture. This is the
  case for all real DICOM content in the corpus, so it is the first path to get right.
- `picture_structure=0` is reserved and is a stream error.
- `concealment_motion_vectors=1` means intra macroblocks carry a motion vector followed by
  a marker bit. Both must be parsed, and predictors updated, even if concealment is never
  actually performed.

## 4. Slice layer

- The optional block in the slice header is a common desync source. After
  `quantiser_scale_code`, an optional group may follow, and then a final `extra_bit_slice`
  is read **unconditionally, outside that optional group**. Getting this wrong desyncs
  every slice in the stream.
- In MPEG-2 a slice cannot span macroblock rows (MPEG-1 allowed it). Derive the row from
  `slice_vertical_position` rather than from a running counter; that is what makes error
  resilience possible.
- Terminate the macroblock loop on the next start code prefix, not on a macroblock count.
  Use the count only as a sanity assertion.

## 5. Macroblock addressing

- `macroblock_address_increment` uses escape codes that add 33 and may repeat.
- **A gap at the start of a slice is not a run of skipped macroblocks.** It means those
  macroblocks are absent (lost or omitted) and should be concealed. Treating them as skips
  (zero-motion copies) is wrong. In an I picture this condition is always a stream error.
- The first macroblock of a slice can never be skipped, and skips are not permitted in
  I pictures at all.

## 6. Intra DC prediction

- DC is differentially predicted, with three independent predictors (Y, Cb, Cr). The four
  luma blocks chain through the single Y predictor in order.
- **Predictors reset at exactly three points:** the start of every slice, after any
  non-intra macroblock, and after any skipped macroblock. Not at every macroblock, and not
  only at slice start.
- The reset value and the DC scaling both depend on `intra_dc_precision`. Keeping the
  predictor in the quantised domain and applying the multiplier at dequantisation time is
  the formulation that generalises across all four precision values.
- The DC size VLC tables extend further in MPEG-2 than in MPEG-1. The additional entries
  only occur when `intra_dc_precision > 0`, so an MPEG-1 table passes every 8-bit test and
  then desyncs on the first higher-precision stream. `mpeg2_field_encoding.ts` uses
  precision 2 and will catch this.

## 7. Coefficient decoding

- Two AC coefficient tables. **Table B.15 is used only for intra blocks when
  `intra_vlc_format=1`.** Non-intra blocks always use B.14 regardless of that flag.
- The "first coefficient" special case, where a leading `1` means a run/level pair rather
  than end-of-block, applies only to non-intra blocks using B.14. Intra blocks start their
  AC scan after the separately-coded DC, so end-of-block is legal immediately.
- **MPEG-2 escape coding is a fixed 12-bit signed level after the escape code.** MPEG-1's
  double-escape form does not exist here. Implementing the MPEG-1 form desyncs on the first
  large coefficient, which means the first detailed I frame.
- Advance the scan position by run + 1 before writing. Off-by-one here is the classic
  coefficient bug. Bail out of the slice if the index exceeds 63 rather than writing out of
  bounds.
- Assert both VLC tables are prefix-free and complete as a unit test. That catches
  transcription errors that would otherwise only surface on rare coefficient values.

## 8. Dequantisation

- **The intra and non-intra formulas differ**, and neither matches MPEG-1. The non-intra
  path includes a sign-dependent term that the intra path does not.
- **SILENT.** The division truncates toward zero. In JavaScript that is `(x / 32) | 0`.
  Using `>> 5` is floor, which is wrong for every negative coefficient. It biases roughly
  half of all coefficients by one step: barely visible on an I frame, and a visible drift
  over a long P chain.
- **SILENT.** MPEG-2 has **no oddification**. MPEG-1's "if the result is even, step it
  toward zero" rule must not be applied.
- **SILENT.** MPEG-2 instead has **mismatch control**: after saturation, sum all 64
  coefficients, and if that sum is even, toggle the low bit of the coefficient at raster
  position (7,7). Use XOR, not subtraction, since they differ for negative values in two's
  complement. This applies to intra and non-intra blocks alike. Omitting it is close to
  invisible on a single frame and severe across a GOP.
  - Efficient form: accumulate parity as coefficients are written, since the parity of a
    sum equals the XOR of the low bits. Zeros contribute nothing.
  - Express the target as raster (7,7). It happens to be the last position in both scans,
    so "the last coefficient" is accidentally correct today, but stating it in raster terms
    keeps it correct if the code is ever restructured.
- Saturate dequantised coefficients before mismatch control.
- Index the quantiser matrix by the **raster** position, from a matrix de-zigzagged at load
  time (section 2).
- `q_scale_type=1` selects a non-linear quantiser scale table rather than doubling the
  code. `quantiser_scale_code=0` is not valid.

## 9. Inverse scan

- `alternate_scan` is a per-picture flag and is **not** implied by interlacing. Progressive
  frames may use it.
- Unit-test both scan tables as bijections of 0..63.

## 10. IDCT and reconstruction

- Input to the IDCT is the saturated dequantised block; output is saturated again before
  use. Final samples clamp to 0..255 after adding the prediction (for non-intra) or
  directly (for intra).
- There is no `+128` DC offset step. The intra DC predictor reset value already places a
  flat block at mid-grey once the transform's DC gain is applied. Needing to add 128 means
  something upstream is wrong.
- The IDCT is **not** bit-exact specified; conformance is defined by the IEEE 1180 accuracy
  criteria. This is the only place where two conforming decoders may legitimately differ.
  `src/idct-reference.js` is nonetheless matched to ffmpeg's `-idct simple` so that tests
  can assert exact equality; `src/idct-fast.js` is then validated against that reference.

## 11. Motion vectors

- `f_code` yields the residual width. Predictors reset at slice start, on intra macroblocks
  without concealment vectors, and on skipped macroblocks in P pictures. A non-intra P
  macroblock that signals no forward motion also resets, and its vector is forced to zero.
- **The range wrap is mandatory, not optional.** After adding the delta to the prediction,
  wrap into the representable range. Without it, vectors near the boundary decode to wildly
  wrong values, which shows up as a single macroblock jumping across the frame.
- `f_code=15` means "unused". It must not be treated as a real range. All I pictures in the
  DICOM corpus carry it.
- **In B pictures, the forward and backward predictors are independent.** A forward-only
  macroblock must leave the backward predictors untouched, and vice versa.
- **SILENT.** Chroma vectors for 4:2:0 are derived by halving with **truncation toward
  zero**, while the half-pel split of any vector uses **floor**. These are different
  operations and the asymmetry is real. Getting the chroma rounding wrong flips the half-pel
  phase for every negative odd component, which reads as slight colour fringing on motion
  rather than as a break.
- **SILENT.** When a field-format vector appears in a frame picture, the vertical predictor
  is scaled by a floor-halving on read and doubled on store, because predictors are held in
  frame units while the coded vector is in field units. In JavaScript `>> 1` is correct
  here and `Math.trunc(x / 2)` is not, for negative odd values.

## 12. Motion compensation

- Half-pel interpolation averages with rounding up. MPEG-2 has no rounding control flag;
  that is a later standard.
- For bidirectional prediction, interpolate each direction independently and then average
  the two results. Averaging source pixels before interpolation is wrong, because each
  prediction rounds separately.
- Vectors may legally point outside the picture. Allocate reference planes with a border
  and replicate edges once per frame rather than clamping on every access. This is both a
  correctness and a performance decision.
- **"16x8" is two different things** and conflating them is a genuine design hazard. In a
  frame picture, field-based prediction uses one vector for the top-field lines and another
  for the bottom-field lines of the same macroblock. In a field picture, 16x8 mode splits
  the macroblock into upper and lower halves within the field. Name them distinctly in code.
- The reference field parity is selected independently of which destination field a vector
  serves. A vector writing the top field may legitimately reference the bottom field.

## 13. Skipped macroblocks

- **P picture:** zero motion vector, prediction from the forward reference, predictors reset.
- **B picture:** the previous macroblock's prediction mode and *all* its vectors are reused,
  and predictors are **not** reset. Applying the P rule here is a common bug that produces
  intermittent blockiness on low-motion B frames.
- Skips always reset the intra DC predictors.

## 14. Reference management and output

- Two reference slots plus the picture under construction. B pictures never become
  references.
- **Do not reorder using `temporal_reference`.** It is modulo 1024 and resets at every GOP
  header. Emit the evicted reference when a new reference picture completes; emit B pictures
  immediately.
- **Flush at end of stream.** The final reference picture is still held when the input ends,
  and dropping it is the most common "output is one frame short" defect.
- **SILENT.** Buffer layout is always even rows = top field, odd rows = bottom field,
  regardless of coding order. `top_field_first` describes display order, not storage. Writing
  the first-decoded field to even rows swaps the fields, which looks perfect on still frames
  and combs badly on motion.
- Two field pictures with complementary structure share one frame buffer. A mismatched or
  missing second field means loss: conceal rather than crash, and never emit a half-decoded
  frame.
- Frame counts must come from the decoder's own picture count. In the DICOM corpus, the
  container's `NumberOfFrames` overcounts the coded pictures in all three files.

## 15. Output and colour

- **SILENT.** Samples are studio range (luma 16..235, chroma 16..240) and must be expanded
  to full range for display. Skipping this gives washed-out, low-contrast output that looks
  fine until compared side by side.
- Use BT.601 coefficients for standard-definition content. `sequence_display_extension`
  may specify otherwise when present.
- **SILENT.** MPEG-2 4:2:0 chroma siting is horizontally co-sited with luma and vertically
  interstitial. MPEG-1 is interstitial in both directions. The difference is a half-pixel
  horizontal shift when upsampling, visible as colour fringing on high-contrast edges.
- Crop to the sequence dimensions. Decoded planes are padded up to macroblock multiples.

---

## Coverage matrix

Instrument the decoder with counters behind a build flag and assert in CI that the corpus
actually reaches each of these. Without this the likely outcome is a green board and an
untested interlaced path.

`picture_structure` (frame, top field, bottom field) - `picture_coding_type` (I, P, B) -
frame motion types (frame, field, dual-prime) - field motion types (field, 16x8,
dual-prime) - `dct_type` both values - `intra_vlc_format` both values - `alternate_scan`
both values - `q_scale_type` both values - `intra_dc_precision` all four - concealment
vectors - skips in P frame, P field and B - escape-coded coefficients - DC size beyond the
MPEG-1 range - motion vector range wrap in both directions - custom quantiser matrix loaded
and reverted - macroblock gap at slice start.

**Known coverage gaps in the current corpus:** dual-prime motion and concealment motion
vectors are not confirmed present in any fixture, and ffmpeg cannot generate either. See
`test/fixtures/README.md`.
