// YUV 4:2:0 to RGBA conversion, in plain JavaScript.
//
// With no GPU in this pass, conversion sits on the critical path alongside the decoder, so
// it is written for speed:
//
//  - The five colour terms are precomputed into lookup tables indexed by the 8-bit sample,
//    so the inner loop does adds and table reads rather than multiplies.
//  - A clamp table replaces per-channel comparisons.
//  - Output is written through a Uint32Array view, so each pixel is one store instead of
//    four byte stores.
//  - Chroma is read once per 2x2 luma quad and reused across all four pixels, and two
//    output rows are produced per pass.
//
// Two colour details that are easy to miss and both look plausible when wrong:
//
//  1. MPEG-2 samples are studio range, luma 16..235 and chroma 16..240, and must be
//     expanded to full range. Skipping that gives a washed-out picture that looks fine
//     until compared side by side.
//  2. MPEG-2 4:2:0 chroma is co-sited horizontally with luma and interstitial vertically,
//     unlike MPEG-1 which is interstitial in both. This matters when upsampling; the
//     nearest-neighbour upsampling used here sidesteps it, and a future interpolating
//     renderer must account for the half-sample horizontal offset.

/** BT.601 coefficients, the correct choice for standard definition content. */
const Y_SCALE = 255 / 219; // studio luma range 16..235 expanded to 0..255
const R_CR = 1.596;
const G_CR = -0.813;
const G_CB = -0.391;
const B_CB = 2.018;

/** Clamp table covering the full range the terms can produce, with headroom. */
const CLAMP_OFFSET = 512;
const CLAMP = (() => {
    const table = new Uint8Array(CLAMP_OFFSET * 2 + 256);
    for (let i = 0; i < table.length; i++) {
        const value = i - CLAMP_OFFSET;
        table[i] = value < 0 ? 0 : value > 255 ? 255 : value;
    }
    return table;
})();

/** Per-sample lookup tables, built once. */
const Y_TABLE = new Int32Array(256);
const R_CR_TABLE = new Int32Array(256);
const G_CR_TABLE = new Int32Array(256);
const G_CB_TABLE = new Int32Array(256);
const B_CB_TABLE = new Int32Array(256);

for (let i = 0; i < 256; i++) {
    Y_TABLE[i] = Math.round((i - 16) * Y_SCALE);
    R_CR_TABLE[i] = Math.round((i - 128) * R_CR);
    G_CR_TABLE[i] = Math.round((i - 128) * G_CR);
    G_CB_TABLE[i] = Math.round((i - 128) * G_CB);
    B_CB_TABLE[i] = Math.round((i - 128) * B_CB);
}

/** True when the platform stores multi-byte integers little-endian. */
const LITTLE_ENDIAN = (() => {
    const probe = new Uint32Array(1);
    new Uint8Array(probe.buffer)[0] = 1;
    return probe[0] === 1;
})();

/**
 * Convert a decoded frame into an RGBA buffer.
 *
 * @param {Frame} frame
 * @param {Uint8ClampedArray|Uint8Array} rgba destination, width * height * 4 bytes
 * @param {number} width cropped display width
 * @param {number} height cropped display height
 */
export function frameToRgba(frame, rgba, width, height) {
    const out = new Uint32Array(rgba.buffer, rgba.byteOffset, width * height);

    const y = frame.y;
    const cb = frame.cb;
    const cr = frame.cr;
    const lumaStride = frame.lumaStride;
    const chromaStride = frame.chromaStride;

    // Two luma rows share one chroma row at 4:2:0, so rows are produced in pairs.
    const pairs = height >> 1;

    for (let row = 0; row < pairs; row++) {
        let yTop = frame.lumaOrigin + row * 2 * lumaStride;
        let yBottom = yTop + lumaStride;
        let chroma = frame.chromaOrigin + row * chromaStride;

        let outTop = row * 2 * width;
        let outBottom = outTop + width;

        for (let col = 0; col < width; col += 2) {
            // One chroma sample serves all four luma samples in the quad.
            const cbValue = cb[chroma];
            const crValue = cr[chroma];
            chroma++;

            const rTerm = R_CR_TABLE[crValue];
            const gTerm = G_CR_TABLE[crValue] + G_CB_TABLE[cbValue];
            const bTerm = B_CB_TABLE[cbValue];

            out[outTop] = pack(Y_TABLE[y[yTop]], rTerm, gTerm, bTerm);
            out[outTop + 1] = pack(Y_TABLE[y[yTop + 1]], rTerm, gTerm, bTerm);
            out[outBottom] = pack(Y_TABLE[y[yBottom]], rTerm, gTerm, bTerm);
            out[outBottom + 1] = pack(Y_TABLE[y[yBottom + 1]], rTerm, gTerm, bTerm);

            yTop += 2;
            yBottom += 2;
            outTop += 2;
            outBottom += 2;
        }
    }

    // An odd final row has no partner; convert it on its own.
    if (height & 1) {
        const row = height - 1;
        let yOffset = frame.lumaOrigin + row * lumaStride;
        let chroma = frame.chromaOrigin + (row >> 1) * chromaStride;
        let outOffset = row * width;
        for (let col = 0; col < width; col++) {
            const cbValue = cb[chroma + (col >> 1)];
            const crValue = cr[chroma + (col >> 1)];
            out[outOffset + col] = pack(
                Y_TABLE[y[yOffset + col]],
                R_CR_TABLE[crValue],
                G_CR_TABLE[crValue] + G_CB_TABLE[cbValue],
                B_CB_TABLE[cbValue]
            );
        }
    }

    return rgba;
}

function pack(luma, rTerm, gTerm, bTerm) {
    const r = CLAMP[luma + rTerm + CLAMP_OFFSET];
    const g = CLAMP[luma + gTerm + CLAMP_OFFSET];
    const b = CLAMP[luma + bTerm + CLAMP_OFFSET];
    // Alpha is always opaque. Byte order in memory must be R, G, B, A.
    return LITTLE_ENDIAN
        ? (0xff000000 | (b << 16) | (g << 8) | r) >>> 0
        : (((r << 24) | (g << 16) | (b << 8) | 0xff) >>> 0);
}

/** Exposed for tests. */
export const colourTables = {
    Y_TABLE,
    R_CR_TABLE,
    G_CR_TABLE,
    G_CB_TABLE,
    B_CB_TABLE,
    LITTLE_ENDIAN,
};
