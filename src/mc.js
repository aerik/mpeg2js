// Motion compensation: half-pel interpolation and prediction formation.
//
// Motion vectors are in half-sample units. The integer part uses floor (an arithmetic
// shift), and the fractional part is the low bit. Floor is correct here for both luma and
// chroma, which is worth stating because the chroma vector DERIVATION one step earlier
// truncates toward zero instead. Two different operations, both deliberate.
//
// Reference planes carry a replicated border, so vectors pointing outside the picture read
// valid samples without any per-access clamping.

/**
 * Predict a rectangular block from a reference plane.
 *
 * @param {Uint8Array} dest destination plane
 * @param {number} destOffset offset of the block's top-left sample
 * @param {number} destStride
 * @param {Uint8Array} ref reference plane
 * @param {number} refOrigin offset of reference sample (0, 0)
 * @param {number} refStride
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

    let src = refOrigin + (y + intY) * refStride + (x + intX);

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
