// 8x8 inverse discrete cosine transform.
//
// Derived from the mathematical definition of the inverse DCT, not ported from or matched
// to any existing decoder. See docs/licensing.md for why that matters here.
//
// The transform is:
//
//   f[y][x] = 1/4 * SUM(u=0..7) SUM(v=0..7) C(u) C(v) F[v][u]
//                   * cos((2x+1) u PI / 16) * cos((2y+1) v PI / 16)
//
//   with C(0) = 1/sqrt(2) and C(k) = 1 otherwise.
//
// It separates into two one-dimensional passes, each of the form
// out[x] = SUM(u) B[x][u] * in[u], with B[x][u] = 1/2 * C(u) * cos((2x+1) u PI / 16).
// The 1/2 in each pass multiplies out to the 1/4 above.
//
// ISO/IEC 13818-2 deliberately does not specify a bit-exact IDCT. Conformance is defined by
// the IEEE 1180 accuracy criteria, which test/unit/idct.test.js checks directly. This is
// the only component of the decoder permitted to differ from another conforming decoder;
// everything else is bit-exact specified.

/** Fixed-point fractional bits in the basis matrix. */
const BASIS_BITS = 14;

/**
 * Bits dropped after the row pass, leaving 4 fractional bits in the intermediate result.
 *
 * This is set by accuracy, not convenience. At 2 fractional bits the overall mean squared
 * error measured against a double-precision transform is about 0.037, which fails the IEEE
 * 1180 limit of 0.02. Each extra fractional bit cuts that error variance fourfold.
 */
const ROW_SHIFT = 10;

/** Bits dropped after the column pass: BASIS_BITS plus the 4 fractional bits kept above. */
const COLUMN_SHIFT = 18;

const ROW_ROUND = 1 << (ROW_SHIFT - 1);
const COLUMN_ROUND = 1 << (COLUMN_SHIFT - 1);
const ROW_DIVISOR = 1 << ROW_SHIFT;
const COLUMN_DIVISOR = 1 << COLUMN_SHIFT;

/**
 * Round to nearest, halves away from zero, and scale down by a power of two.
 *
 * Two reasons this is not the usual `(sum + round) >> shift`:
 *
 * 1. `>>` rounds toward negative infinity, so negating the input does not negate the
 *    output. IEEE 1180 requires exactly that symmetry, and without it the DC-only shortcut
 *    also disagrees with the full transform on negative coefficients.
 * 2. `>>` coerces to int32. At this precision the theoretical worst-case column sum exceeds
 *    2^31, so a shift could wrap. Dividing keeps the arithmetic in doubles, which are exact
 *    well beyond the range involved here.
 */
function scaleRound(sum, divisor, round) {
    return sum >= 0
        ? Math.floor((sum + round) / divisor)
        : -Math.floor((round - sum) / divisor);
}

/** Annex A saturates IDCT output to this range. */
export const IDCT_OUTPUT_MIN = -256;
export const IDCT_OUTPUT_MAX = 255;

/**
 * Basis matrix in fixed point, indexed [x * 8 + u].
 * Built once at module load from the cosine definition above.
 */
export const IDCT_BASIS = (() => {
    const basis = new Int32Array(64);
    const scale = 1 << BASIS_BITS;
    for (let x = 0; x < 8; x++) {
        for (let u = 0; u < 8; u++) {
            const c = u === 0 ? Math.SQRT1_2 : 1;
            const value = 0.5 * c * Math.cos(((2 * x + 1) * u * Math.PI) / 16);
            basis[x * 8 + u] = Math.round(value * scale);
        }
    }
    return basis;
})();

/** Scratch for the row pass. Module-level so the hot path allocates nothing. */
const intermediate = new Int32Array(64);

function saturate(value) {
    if (value < IDCT_OUTPUT_MIN) return IDCT_OUTPUT_MIN;
    if (value > IDCT_OUTPUT_MAX) return IDCT_OUTPUT_MAX;
    return value;
}

/**
 * Inverse DCT of an 8x8 block.
 *
 * @param {Int16Array|Int32Array} block 64 dequantised coefficients in raster order
 * @param {Int16Array} out 64 spatial samples, saturated to [-256, 255]
 * @param {number} [nonZeroCount] number of non-zero coefficients, if already known
 * @param {number} [lastNonZero] highest raster index holding a non-zero coefficient
 */
export function idct(block, out, nonZeroCount = -1, lastNonZero = -1) {
    // DC-only blocks are extremely common, especially in predicted pictures, and the whole
    // transform collapses to a constant: every output equals F[0][0] / 8.
    if (nonZeroCount === 1 && lastNonZero === 0) {
        // A DC-only block produces a constant, so the whole transform collapses to one
        // value. This reproduces the general path's arithmetic exactly rather than taking
        // the mathematically exact F[0][0]/8: the two-pass path rounds twice and the exact
        // form rounds once, so they disagree by one often enough to matter. Identical
        // output regardless of which path runs is worth more here than the extra accuracy,
        // since the general path is what IEEE 1180 conformance was measured on.
        //
        // Basis column u=0 is constant across x, so a single coefficient serves both passes.
        const basis = IDCT_BASIS[0];
        const rowValue = scaleRound(basis * block[0], ROW_DIVISOR, ROW_ROUND);
        const dc = saturate(scaleRound(basis * rowValue, COLUMN_DIVISOR, COLUMN_ROUND));
        out.fill(dc);
        return out;
    }

    // Row pass.
    for (let y = 0; y < 8; y++) {
        const row = y << 3;

        // A row of all zeros contributes nothing, and skipping it is a large win on the
        // sparse blocks that dominate real streams.
        if (
            (block[row] |
                block[row + 1] |
                block[row + 2] |
                block[row + 3] |
                block[row + 4] |
                block[row + 5] |
                block[row + 6] |
                block[row + 7]) === 0
        ) {
            intermediate[row] = 0;
            intermediate[row + 1] = 0;
            intermediate[row + 2] = 0;
            intermediate[row + 3] = 0;
            intermediate[row + 4] = 0;
            intermediate[row + 5] = 0;
            intermediate[row + 6] = 0;
            intermediate[row + 7] = 0;
            continue;
        }

        for (let x = 0; x < 8; x++) {
            const b = x << 3;
            const sum =
                IDCT_BASIS[b] * block[row] +
                IDCT_BASIS[b + 1] * block[row + 1] +
                IDCT_BASIS[b + 2] * block[row + 2] +
                IDCT_BASIS[b + 3] * block[row + 3] +
                IDCT_BASIS[b + 4] * block[row + 4] +
                IDCT_BASIS[b + 5] * block[row + 5] +
                IDCT_BASIS[b + 6] * block[row + 6] +
                IDCT_BASIS[b + 7] * block[row + 7];
            intermediate[row + x] = scaleRound(sum, ROW_DIVISOR, ROW_ROUND);
        }
    }

    // Column pass.
    for (let x = 0; x < 8; x++) {
        for (let y = 0; y < 8; y++) {
            const b = y << 3;
            const sum =
                IDCT_BASIS[b] * intermediate[x] +
                IDCT_BASIS[b + 1] * intermediate[8 + x] +
                IDCT_BASIS[b + 2] * intermediate[16 + x] +
                IDCT_BASIS[b + 3] * intermediate[24 + x] +
                IDCT_BASIS[b + 4] * intermediate[32 + x] +
                IDCT_BASIS[b + 5] * intermediate[40 + x] +
                IDCT_BASIS[b + 6] * intermediate[48 + x] +
                IDCT_BASIS[b + 7] * intermediate[56 + x];
            out[(y << 3) + x] = saturate(scaleRound(sum, COLUMN_DIVISOR, COLUMN_ROUND));
        }
    }

    return out;
}

/**
 * Double-precision reference IDCT, straight from the definition.
 * Used only by the accuracy tests, as the ground truth the integer transform is measured
 * against. Never called during decoding.
 */
export function idctReferenceFloat(block, out) {
    for (let y = 0; y < 8; y++) {
        for (let x = 0; x < 8; x++) {
            let sum = 0;
            for (let v = 0; v < 8; v++) {
                const cv = v === 0 ? Math.SQRT1_2 : 1;
                for (let u = 0; u < 8; u++) {
                    const cu = u === 0 ? Math.SQRT1_2 : 1;
                    sum +=
                        cu *
                        cv *
                        block[v * 8 + u] *
                        Math.cos(((2 * x + 1) * u * Math.PI) / 16) *
                        Math.cos(((2 * y + 1) * v * Math.PI) / 16);
                }
            }
            out[y * 8 + x] = sum / 4;
        }
    }
    return out;
}
