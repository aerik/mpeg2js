// Motion compensation: half-pel interpolation and prediction formation.
//
// Motion vectors are in half-sample units. The integer part uses floor (an arithmetic
// shift), and the fractional part is the low bit. Floor is correct here for both luma and
// chroma, which is worth stating because the chroma vector DERIVATION one step earlier
// truncates toward zero instead. Two different operations, both deliberate.
//
// Reference planes carry a replicated border, so vectors pointing a little outside the
// picture read valid samples without any per-access clamping. The border does NOT cover the
// largest vector Table 7-8 permits (f_code 9 reaches 2048 samples), and it does not need to:
// 13818-2 7.6.3.8 requires that a bitstream only demand predictions from slices actually
// encoded, which under the restricted slice structure used by MP@ML and MP@HL means
// reconstructed vectors never refer outside the coded picture at all. The clamp below exists
// for streams that break that rule, not for ones that keep it.

/**
 * Predict a rectangular block from a reference plane.
 *
 * @param {Uint8Array} dest destination plane
 * @param {number} destOffset offset of the block's top-left sample
 * @param {number} destStride
 * @param {Uint8Array} ref reference plane
 * @param {number} refOrigin offset of reference sample (0, 0)
 * @param {number} refStride distance between rows as this prediction reads them, so twice
 *        the plane stride when a field is being read out of a frame
 * @param {number} refWidth picture width of the reference plane, excluding the border
 * @param {number} refBorder border width of the reference plane in its own samples
 * @param {number} x block position in samples
 * @param {number} y block position in samples
 * @param {number} width
 * @param {number} height
 * @param {number} mvX horizontal vector in half-sample units
 * @param {number} mvY vertical vector in half-sample units
 */
export function predictBlock(
    dest,
    destOffset,
    destStride,
    ref,
    refOrigin,
    refStride,
    refWidth,
    refBorder,
    x,
    y,
    width,
    height,
    mvX,
    mvY
) {
    // Arithmetic shift, so this floors for negative vectors as required.
    const intX = mvX >> 1;
    const intY = mvY >> 1;
    const halfX = mvX & 1;
    const halfY = mvY & 1;

    // Confine the read window to the padded plane.
    //
    // A conforming stream never trips this (see the note at the top of the file), so it does
    // not alter any correct decode. A corrupt or truncated one can produce any vector at all,
    // and unclamped those reads either wrap onto the neighbouring row or run off the end of
    // the plane, where a Uint8Array yields undefined and the arithmetic turns the whole block
    // to zero. Both look like decoder faults rather than like damaged input.
    //
    // Clamping the window is exact here, not an approximation of per-sample clamping. Every
    // border sample already holds the edge sample replicated outward, and the border is wide
    // enough that any window starting beyond it lies wholly outside the picture, so all of
    // its samples resolve to that same edge sample either way. That needs
    // border + 1 >= size + halfPel, which holds with nothing to spare in the field cases:
    // luma frame 33 >= 17, luma field 17 >= 17, chroma frame 17 >= 9, chroma field 9 >= 9.
    let srcX = x + intX;
    const minX = -refBorder;
    const maxX = refWidth + refBorder - width - halfX;
    if (srcX < minX) srcX = minX;
    else if (srcX > maxX) srcX = maxX;

    let src = refOrigin + (y + intY) * refStride + srcX;

    // Vertically, clamp against the plane's own extent rather than a row count. Moving by
    // whole rows of refStride keeps both the column and the field parity intact, which a
    // bounds check on the raw offset would not, and every border row holds the replicated
    // edge row whichever one we land on.
    const span = (height - 1 + halfY) * refStride + width - 1 + halfX;
    if (src < 0) {
        src += Math.ceil(-src / refStride) * refStride;
    } else if (src + span >= ref.length) {
        src -= Math.ceil((src + span - ref.length + 1) / refStride) * refStride;
    }

    if (halfX === 0 && halfY === 0) {
        for (let row = 0; row < height; row++) {
            for (let col = 0; col < width; col++) dest[destOffset + col] = ref[src + col];
            src += refStride;
            destOffset += destStride;
        }
        return;
    }

    // MPEG-2 has no rounding control flag; interpolation always rounds up. That flag
    // belongs to later standards and adding it here would bias every predicted sample.
    if (halfX === 1 && halfY === 0) {
        for (let row = 0; row < height; row++) {
            for (let col = 0; col < width; col++) {
                dest[destOffset + col] = (ref[src + col] + ref[src + col + 1] + 1) >> 1;
            }
            src += refStride;
            destOffset += destStride;
        }
        return;
    }

    if (halfX === 0 && halfY === 1) {
        for (let row = 0; row < height; row++) {
            for (let col = 0; col < width; col++) {
                dest[destOffset + col] = (ref[src + col] + ref[src + col + refStride] + 1) >> 1;
            }
            src += refStride;
            destOffset += destStride;
        }
        return;
    }

    for (let row = 0; row < height; row++) {
        for (let col = 0; col < width; col++) {
            dest[destOffset + col] =
                (ref[src + col] +
                    ref[src + col + 1] +
                    ref[src + col + refStride] +
                    ref[src + col + refStride + 1] +
                    2) >>
                2;
        }
        src += refStride;
        destOffset += destStride;
    }
}

/**
 * Average two predictions that were each interpolated independently.
 *
 * The two directions must be interpolated separately and only then averaged. Averaging the
 * source samples before interpolation is a different and wrong computation, because each
 * prediction rounds on its own.
 */
export function averageBlocks(dest, destOffset, destStride, other, otherOffset, otherStride, width, height) {
    for (let row = 0; row < height; row++) {
        for (let col = 0; col < width; col++) {
            dest[destOffset + col] = (dest[destOffset + col] + other[otherOffset + col] + 1) >> 1;
        }
        destOffset += destStride;
        otherOffset += otherStride;
    }
}

/**
 * Add an inverse-transformed residual to a prediction already sitting in the destination.
 *
 * @param {Int16Array} residual 64 samples from the IDCT
 */
export function addResidual(dest, destOffset, destStride, residual) {
    let s = 0;
    for (let row = 0; row < 8; row++) {
        for (let col = 0; col < 8; col++) {
            const value = dest[destOffset + col] + residual[s + col];
            dest[destOffset + col] = value < 0 ? 0 : value > 255 ? 255 : value;
        }
        s += 8;
        destOffset += destStride;
    }
}

/**
 * Add a residual whose rows advance by two, for field-organised luma blocks.
 */
export function addResidualField(dest, destOffset, destStride, residual) {
    let s = 0;
    const step = destStride * 2;
    for (let row = 0; row < 8; row++) {
        for (let col = 0; col < 8; col++) {
            const value = dest[destOffset + col] + residual[s + col];
            dest[destOffset + col] = value < 0 ? 0 : value > 255 ? 255 : value;
        }
        s += 8;
        destOffset += step;
    }
}
