// Static tables from ISO/IEC 13818-2.
//
// Coefficient VLC tables arrive with the intra decoder (M2). This file currently holds the
// coefficient scan orders and the default quantiser matrices, both of which the header
// parser already needs.

// ---------------------------------------------------------------------------------------
// Coefficient scan orders.
//
// Both map a scan position (0..63) to a raster position within the 8x8 block. Which one is
// in force is a per-picture flag (alternate_scan) and is NOT implied by interlacing:
// progressive pictures may use the alternate scan.
// ---------------------------------------------------------------------------------------

/** The default "zigzag" scan. */
export const SCAN_ZIGZAG = new Uint8Array([
     0,  1,  8, 16,  9,  2,  3, 10,
    17, 24, 32, 25, 18, 11,  4,  5,
    12, 19, 26, 33, 40, 48, 41, 34,
    27, 20, 13,  6,  7, 14, 21, 28,
    35, 42, 49, 56, 57, 50, 43, 36,
    29, 22, 15, 23, 30, 37, 44, 51,
    58, 59, 52, 45, 38, 31, 39, 46,
    53, 60, 61, 54, 47, 55, 62, 63,
]);

/** The alternate scan, selected by alternate_scan=1. MPEG-2 only. */
export const SCAN_ALTERNATE = new Uint8Array([
     0,  8, 16, 24,  1,  9,  2, 10,
    17, 25, 32, 40, 48, 56, 57, 49,
    41, 33, 26, 18,  3, 11,  4, 12,
    19, 27, 34, 42, 50, 58, 35, 43,
    51, 59, 20, 28,  5, 13,  6, 14,
    21, 29, 36, 44, 52, 60, 37, 45,
    53, 61, 22, 30,  7, 15, 23, 31,
    38, 46, 54, 62, 39, 47, 55, 63,
]);

// ---------------------------------------------------------------------------------------
// Default quantiser matrices.
//
// Both are expressed here in ZIGZAG order, which is the order matrices are transmitted in
// and therefore the order they are conventionally written. Use dezigzag() before indexing
// them by raster position.
// ---------------------------------------------------------------------------------------

/** Default intra quantiser matrix, in zigzag order. */
export const DEFAULT_INTRA_QUANTISER_MATRIX = new Uint8Array([
     8, 16, 16, 19, 16, 19, 22, 22,
    22, 22, 22, 22, 26, 24, 26, 27,
    27, 27, 26, 26, 26, 26, 27, 27,
    27, 29, 29, 29, 34, 34, 34, 29,
    29, 29, 27, 27, 29, 29, 32, 32,
    34, 34, 37, 38, 37, 35, 35, 34,
    35, 38, 38, 40, 40, 40, 48, 48,
    46, 46, 56, 56, 58, 69, 69, 83,
]);

/** Default non-intra quantiser matrix: uniform, so scan order does not affect it. */
export const DEFAULT_NON_INTRA_QUANTISER_MATRIX = new Uint8Array(64).fill(16);

/**
 * Convert a matrix from transmitted (zigzag) order into raster order.
 *
 * Quantiser matrices are ALWAYS transmitted in the default zigzag order, even when the
 * picture uses the alternate scan. Applying the alternate scan here instead produces a
 * mild, uniform quality loss that looks entirely plausible, which is why this function
 * takes no scan argument: there is only one correct answer.
 */
export function dezigzag(zigzagOrdered, out = new Uint8Array(64)) {
    for (let i = 0; i < 64; i++) out[SCAN_ZIGZAG[i]] = zigzagOrdered[i];
    return out;
}

/** Default intra quantiser matrix in raster order, ready to index by coefficient position. */
export const DEFAULT_INTRA_QUANTISER_MATRIX_RASTER = dezigzag(DEFAULT_INTRA_QUANTISER_MATRIX);

/** Default non-intra quantiser matrix in raster order. */
export const DEFAULT_NON_INTRA_QUANTISER_MATRIX_RASTER = dezigzag(
    DEFAULT_NON_INTRA_QUANTISER_MATRIX
);

// ---------------------------------------------------------------------------------------
// Quantiser scale.
// ---------------------------------------------------------------------------------------

/**
 * Non-linear quantiser scale, selected by q_scale_type=1, indexed by quantiser_scale_code.
 * Index 0 is unused; a code of 0 is not valid in a bitstream.
 *
 * When q_scale_type=0 the scale is simply 2 * quantiser_scale_code.
 */
export const NON_LINEAR_QUANTISER_SCALE = new Uint8Array([
     0,  1,  2,  3,  4,  5,   6,   7,
     8, 10, 12, 14, 16, 18,  20,  22,
    24, 28, 32, 36, 40, 44,  48,  52,
    56, 64, 72, 80, 88, 96, 104, 112,
]);

/** Resolve quantiser_scale_code to the effective quantiser scale. */
export function quantiserScale(code, qScaleType) {
    return qScaleType ? NON_LINEAR_QUANTISER_SCALE[code] : code << 1;
}
