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
 *
 * There are two of these rather than one function taking the divisor, and that is the single
 * largest win in this file. With the divisor as a parameter it is a runtime value, so the
 * engine has to emit a real double division; as a literal constant it folds into a
 * multiplication by the reciprocal. A power of two reciprocal is exact, so the results are
 * bit-identical. It runs around 128 times per block, which is why it outweighs the ~1000
 * multiply-accumulates the transform itself performs.
 */
function scaleRow(sum) {
    return sum >= 0
        ? Math.floor((sum + ROW_ROUND) / ROW_DIVISOR)
        : -Math.floor((ROW_ROUND - sum) / ROW_DIVISOR);
}

function scaleColumn(sum) {
    return sum >= 0
        ? Math.floor((sum + COLUMN_ROUND) / COLUMN_DIVISOR)
        : -Math.floor((COLUMN_ROUND - sum) / COLUMN_DIVISOR);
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

/**
 * Which rows of `intermediate` carry data, filled by the row pass and read by the column pass.
 *
 * This is where nearly all of the transform's cost is decided, and the reason is mismatch
 * control. It toggles the low bit of the last coefficient whenever the block's sum is even, so
 * roughly half of all blocks end up with a lone coefficient sitting at raster index 63. That
 * one coefficient is in the last row, which is why measured over a 1920x1080 stream:
 *
 *   - the DC-only shortcut below fires on 0.8% of blocks, not the majority the design expected
 *   - 59.5% of blocks have exactly two non-zero rows, and they are rows 0 and 7
 *   - only 27.4% are dense (0.4% on the real DICOM content)
 *
 * So the useful sparsity is not "how many coefficients" but "which rows", and it survives
 * mismatch control where every other shortcut does not.
 */
const activeRows = new Int32Array(8);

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
        const rowValue = scaleRow(basis * block[0]);
        const dc = saturate(scaleColumn(basis * rowValue));
        out.fill(dc);
        return out;
    }

    // Row pass. Rows that contribute nothing are left out of activeRows rather than zeroed,
    // so the column pass never reads them and the stale values they still hold cost nothing.
    let activeCount = 0;

    for (let y = 0; y < 8; y++) {
        const row = y << 3;
        const dc = block[row];
        const ac =
            block[row + 1] |
            block[row + 2] |
            block[row + 3] |
            block[row + 4] |
            block[row + 5] |
            block[row + 6] |
            block[row + 7];

        if (ac === 0) {
            if (dc === 0) continue;

            // Basis column u=0 is 0.5 * (1/sqrt2) * cos(0) for every x, so a row holding only
            // its first coefficient transforms to a constant row. Splitting the zero test into
            // "first coefficient" and "the rest" costs nothing over testing all eight at once
            // and catches this, which is the row 0 of every block in the dominant case above.
            const value = scaleRow(IDCT_BASIS[0] * dc);
            intermediate[row] = value;
            intermediate[row + 1] = value;
            intermediate[row + 2] = value;
            intermediate[row + 3] = value;
            intermediate[row + 4] = value;
            intermediate[row + 5] = value;
            intermediate[row + 6] = value;
            intermediate[row + 7] = value;
            activeRows[activeCount++] = y;
            continue;
        }

        for (let x = 0; x < 8; x++) {
            const b = x << 3;
            const sum =
                IDCT_BASIS[b] * dc +
                IDCT_BASIS[b + 1] * block[row + 1] +
                IDCT_BASIS[b + 2] * block[row + 2] +
                IDCT_BASIS[b + 3] * block[row + 3] +
                IDCT_BASIS[b + 4] * block[row + 4] +
                IDCT_BASIS[b + 5] * block[row + 5] +
                IDCT_BASIS[b + 6] * block[row + 6] +
                IDCT_BASIS[b + 7] * block[row + 7];
            intermediate[row + x] = scaleRow(sum);
        }
        activeRows[activeCount++] = y;
    }

    // Column pass, summing only over the rows that carry data. Dropping terms that are exactly
    // zero cannot change the result: these are integer products accumulated well inside the
    // range a double represents exactly, so the output stays bit-identical to summing all
    // eight. The one and two row cases are written out rather than looped because between them
    // they are 61.6% of blocks at HD and 38.8% on the real DICOM content.
    if (activeCount === 0) {
        out.fill(0);
        return out;
    }

    if (activeCount === 1) {
        const v0 = activeRows[0];
        const i0 = v0 << 3;
        for (let x = 0; x < 8; x++) {
            const s0 = intermediate[i0 + x];
            for (let y = 0; y < 8; y++) {
                out[(y << 3) + x] = saturate(scaleColumn(IDCT_BASIS[(y << 3) + v0] * s0));

            }
        }
        return out;
    }

    if (activeCount === 2) {
        const v0 = activeRows[0];
        const v1 = activeRows[1];
        const i0 = v0 << 3;
        const i1 = v1 << 3;
        for (let x = 0; x < 8; x++) {
            const s0 = intermediate[i0 + x];
            const s1 = intermediate[i1 + x];
            for (let y = 0; y < 8; y++) {
                const b = y << 3;
                out[b + x] = saturate(scaleColumn(IDCT_BASIS[b + v0] * s0 + IDCT_BASIS[b + v1] * s1));

            }
        }
        return out;
    }

    for (let x = 0; x < 8; x++) {
        for (let y = 0; y < 8; y++) {
            const b = y << 3;
            let sum = 0;
            for (let i = 0; i < activeCount; i++) {
                const v = activeRows[i];
                sum += IDCT_BASIS[b + v] * intermediate[(v << 3) + x];
            }
            out[b + x] = saturate(scaleColumn(sum));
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
