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
- **SILENT.** A luma matrix loaded by `quant_matrix_extension` replaces the **chroma** matrix
  too. At 4:2:0 this is forced rather than optional: `load_chroma_intra_quantiser_matrix`
  shall be zero there, so the luma matrix is the only matrix that exists. Keeping a separate
  stale chroma copy leaves luma decoding perfectly while chroma dequantises against the wrong
  matrix, which reads as a colour space quibble, not a decoder fault. Do the copy *before*
  reading any explicit chroma matrix, since 4:2:2 and 4:4:4 may then override it.
- The default non-intra matrix is uniform (all 16), so its scan order does not matter. The
  default intra matrix is not uniform, so its order does.
- **The aspect ratio field means something different from MPEG-1.** In MPEG-2 it encodes a
  *display* aspect ratio; in MPEG-1 the same field was a *pixel* aspect ratio. Reusing the
  MPEG-1 interpretation gives wrong display geometry.
- Reject `chroma_format` other than 4:2:0 with a typed error. 4:2:2 and 4:4:4 are out of
  scope and must not be decoded into garbage.
- **Level constrains size and rate, not coding tools.** Low, Main, High 1440 and High all
  share one tool set, so a decoder that handles Main Level handles High Level too unless
  something in it is sized to a particular level. Rejecting High Level costs DICOM PS3.5
  8.2.6, transfer syntax `1.2.840.10008.1.2.4.101`, for no implementation reason. Reject only
  the reserved level values, because a level the table does not know means a header that was
  not understood.
- **SILENT.** Validate **every** sequence extension, not just the first one seen. A stream can
  begin inside what the decoder supports and leave it part way through, and `resolutionchange.mpg`
  proves it happens in practice by switching frame size at picture 33. Validating once lets a
  later header introduce a chroma format or a frame size that was supposed to be refused, past
  the guard that exists to refuse it. Rebuild the frame pool on that change, and announce the
  new size, or a renderer keeps drawing at the old geometry.
- `horizontal_size` and `vertical_size` are 14 bits each, so a corrupt header can ask for
  roughly 16383x16383 - about 400 MB for one frame buffer, and several times that once the
  pool fills. Cap the frame size before allocating. This is a resource guard, not a
  conformance check, and belongs far above any frame a level permits so no real stream meets
  it.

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
  criteria. This is the only place where two conforming decoders may legitimately differ, and
  it is why whole-stream pixel comparisons here use a tolerance while everything else is
  asserted exactly. There is one transform, `src/idct.js`, derived from the definition and
  pinned by `test/unit/idct.test.js`. The two-file reference-plus-fast arrangement sketched in
  the original plan was never built and is not needed: the fast paths are all bit-identical to
  the direct form, so they are checked by equality rather than by tolerance.
- **Sparsity that survives mismatch control is the only sparsity worth exploiting.** The
  obvious DC-only shortcut fires on under 1% of blocks, because mismatch control toggles the
  last coefficient whenever a block's sum is even and so leaves roughly half of all blocks with
  a lone value at raster index 63. That single coefficient defeats "how many coefficients are
  set" as a test. Counting non-zero *rows* survives it: 59.5% of blocks at HD have exactly two
  non-zero rows, 0 and 7.
- An even/odd butterfly is worth about a third of the transform's running time, and it can be
  made **exactly** equivalent rather than merely accurate. `B[7-x][u] = (-1)^u B[x][u]` follows
  from `cos(u PI - t) = (-1)^u cos(t)`, so splitting the sum by the parity of `u` only regroups
  integer products, and integer addition does not care how it is grouped. Take the constants
  from the basis matrix rather than rounding cosines a second time and the output is bit for
  bit unchanged, which keeps hash comparison usable and carries IEEE 1180 conformance over
  instead of forcing it to be re-established.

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
- Allocate reference planes with a border and replicate edges once per frame rather than
  clamping on every access. This is both a correctness and a performance decision.
- **The border does not have to cover the largest legal vector, and cannot.** Table 7-8 allows
  vectors reaching 2048 samples at `f_code` 9, which no sane border matches. It does not need
  to, because 7.6.3.8 requires that a bitstream only demand predictions from slices actually
  encoded, and under the restricted slice structure MP@ML and MP@HL both use that means
  reconstructed vectors never refer outside the coded picture at all. A border sized to a
  block plus its half-pel tap is sufficient for every conforming stream.
- **A corrupt stream is a different matter, and the failure does not look like corruption.**
  Damaged input can carry any vector, and an unclamped read one sample past the border wraps
  onto the neighbouring row while one far past it runs off the typed array, where `undefined`
  turns the whole block to zero. Both read as decoder faults rather than as damaged input, on
  exactly the truncated transfer a viewer is most likely to meet. Clamp the read *window*
  rather than each sample: it costs a few comparisons per block instead of per pixel, and it
  is exactly equivalent as long as the border is at least a block wide, since a window pushed
  past the border lies wholly outside the picture and every sample in it resolves to the same
  edge sample either way.
- Borders are replicated a **frame** row at a time, so field addressing does not get exact
  edge replication at the picture's bottom edge: the rows below hold the last frame row, which
  belongs to the other field. Padding per parity would fix the field case and break the frame
  case in exchange. ffmpeg pads per frame row for the same reason. Only out-of-range vectors
  can observe the difference, so it costs nothing on conforming input.
- **"16x8" is two different things** and conflating them is a genuine design hazard. In a
  frame picture, field-based prediction uses one vector for the top-field lines and another
  for the bottom-field lines of the same macroblock. In a field picture, 16x8 mode splits
  the macroblock into upper and lower halves within the field. Name them distinctly in code.
- The reference field parity is selected independently of which destination field a vector
  serves. A vector writing the top field may legitimately reference the bottom field.
- **SILENT.** In a field picture the reference field of a given parity is not always in a
  reference slot. For the **second field of a P frame**, the opposite-parity field is the
  *first field of the frame currently being decoded* (7.6.2.1, Figures 7-7 and 7-8), which is
  still under construction. Taking it from the previous reference frame instead reads a field
  one whole frame stale: the picture stays recognisable and only alternate lines lag, so it
  looks like judder rather than corruption. B pictures never hit this, because a B field is
  not a reference and neither is its partner.
- Pad frame borders after **every field**, not after every frame, or the second field of a
  pair references an unpadded first field.
- **SILENT.** A field picture's assumed motion type is *field-based*, so an intra macroblock
  carrying concealment motion vectors emits a `motion_vertical_field_select` bit **before**
  the vector. A frame picture assumes frame-based and emits no such bit. Missing that one bit
  desynchronises every following macroblock, and only on interlaced streams that also use
  concealment.

## 12a. Dual prime

- Only valid in P pictures, and only where no B pictures intervene.
- `dmvector` is **interleaved** between the vector components, not appended after them:
  horizontal component, `dmvector[0]`, vertical component, `dmvector[1]`. Reading both
  components then both differentials consumes the same number of bits and desynchronises
  nothing immediately, so the mistake survives until the vectors are simply wrong.
- No `motion_vertical_field_select` bit is present, because `dmv` is 1.
- The derivation is `((v * m) // 2) + e + dmvector`, where `//` is the spec's *round to
  nearest, halves away from zero*. That is a third division, distinct from `/` (toward zero)
  and `DIV` (toward minus infinity); all three appear in this standard and agree on every
  positive even value.
- `m` is the field distance to the opposite-parity reference (Table 7-11). In a field picture
  it is always 1. In a frame picture it depends on `top_field_first`: 1 and 3, swapped when
  the bottom field leads.
- `e` corrects for the line offset between fields (Table 7-12): `+1` predicting a bottom
  field from a top reference, `-1` for the reverse. Reversing the sign displaces the
  opposite-parity half of every prediction by two frame lines, which averages against a
  correct same-parity prediction into a soft vertical smear rather than anything obviously
  broken.
- Range wrapping does **not** apply to the derived vectors.

## 13. Skipped macroblocks

- **P frame picture:** zero motion vector, prediction from the forward reference, predictors
  reset.
- **B frame picture:** the previous macroblock's prediction mode and *all* its vectors are
  reused, and predictors are **not** reset. Applying the P rule here is a common bug that
  produces intermittent blockiness on low-motion B frames.
- **P field picture:** field-based, zero vector, from the field of the **same parity**,
  predictors reset.
- **B field picture:** field-based, from the field of the **same parity**, direction copied
  from the previous macroblock, vectors from the predictors, predictors untouched. Note the
  field select is *not* inherited even though the direction is.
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
- **SILENT.** When decoding begins part way into a stream, the group's leading B pictures
  must be DROPPED, and `closed_gop` must not be consulted in that decision. The flag says
  those pictures do not predict across the group boundary, so they can be decoded from this
  group alone. It does not say they belong to this group: they still *display* before its I
  picture. Emitting them hands back frames belonging to the previous group and shifts every
  frame after a seek. Nothing looks wrong - no error, correct pixels, correct count, only
  the mapping is off, and only from the second group onward.
- **The drop flag cannot be cleared when the I picture arrives.** Leading B pictures are
  coded *after* the I picture they display before, so clearing it there disarms it exactly
  one picture too early. Clear it when both reference slots are populated instead, which is
  the moment the group is properly anchored. Getting this wrong throws on every leading B
  picture and takes its whole run of slices with it - thousands of errors, and still no
  wrong pixels, because a thrown picture emits nothing just as a dropped one does.
- Incomplete references identify the leading B pictures exactly: they are the only B
  pictures reached before a group's second reference picture. Decoding forward from the
  start of a stream never produces one.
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

**Known coverage gap:** dual prime inside a **frame** picture. The corpus reaches dual prime
only through `mpeg2_field_encoding.ts`, which is field-picture throughout, and no encoder
available here can produce the frame variant. That branch shares its arithmetic with the
verified field path but is not itself exercised;
`test/conformance/field-pictures.test.js` asserts the gap so it stays visible.

Everything else in the matrix above is reached. `sony-ct3.bs` covers field and frame pictures
mixed in one sequence, both field orders, and I+P field pairing; `mpeg2_field_encoding.ts`
covers 16x8 and dual prime; `tcela-6.bits` covers concealment motion vectors.

---

## Verifying against ffmpeg

One trap belongs to the harness rather than the decoder, and it imitates a decoder bug well
enough to be worth recording.

**Pass `-vsync 0` when extracting reference frames.** Without it ffmpeg conforms rawvideo
output to a constant frame rate and **duplicates** any picture carrying `repeat_first_field`.
The reference then holds more frames than the stream codes, and every comparison after the
first repeat is off by one. That presents as a decoder correct for the first frames and then
catastrophically wrong, with a steeply falling PSNR slope, which is a convincing imitation of
a reference-management fault. Only interlaced conformance streams tend to set the flag, so
the harness defect stays hidden until exactly the content that is hardest to debug.
