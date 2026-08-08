// Block layer: coefficient decoding, inverse scan, dequantisation and mismatch control.
//
// This file holds the densest concentration of things that go wrong quietly. Almost every
// rule here has an MPEG-1 counterpart that differs slightly, and getting one wrong produces
// output that looks like a slightly noisy or slightly soft picture rather than anything
// obviously broken. Each one is called out at the point it applies.

import { BitstreamError } from './errors.js';
import { SCAN_ALTERNATE, SCAN_ZIGZAG, quantiserScale } from './tables.js';
import {
    VLC_DCT_COEFF_TABLE0,
    VLC_DCT_COEFF_TABLE0_FIRST,
    VLC_DCT_COEFF_TABLE1,
    VLC_DCT_DC_SIZE_CHROMINANCE,
    VLC_DCT_DC_SIZE_LUMINANCE,
    VLC_END_OF_BLOCK,
    VLC_ESCAPE,
    VLC_INVALID,
    vlcLevel,
    vlcRun,
} from './vlc.js';

/** Dequantised coefficients are clamped to this range before mismatch control. */
const COEFF_MIN = -2048;
const COEFF_MAX = 2047;

/** Colour component index per block, for 4:2:0: blocks 0..3 luma, 4 is Cb, 5 is Cr. */
export const BLOCK_COLOUR_COMPONENT = new Uint8Array([0, 0, 0, 0, 1, 2]);

export class BlockDecoder {
    constructor() {
        /** Dequantised coefficients in raster order, reused for every block. */
        this.coefficients = new Int16Array(64);
        /** DC predictors, one per colour component. */
        this.dcPredictor = new Int32Array(3);

        this.nonZeroCount = 0;
        this.lastNonZero = -1;

        // Scratch list of written positions, so the buffer can be cleared by touching only
        // what was set. Blocks are typically sparse, and clearing all 64 entries per block
        // is a measurable cost across a frame.
        this._written = new Uint8Array(64);
        this._writtenCount = 0;
    }

    /**
     * Reset the DC predictors.
     *
     * Required at exactly three points: the start of every slice, after any non-intra
     * macroblock, and after any skipped macroblock. Not at every macroblock, and not only
     * at slice start.
     *
     * The reset value depends on intra_dc_precision, because the predictor is held in the
     * quantised domain and scaled at dequantisation time. That formulation is what lets the
     * same code serve all four precisions.
     */
    resetDcPredictors(intraDcPrecision) {
        const value = 1 << (7 + intraDcPrecision);
        this.dcPredictor[0] = value;
        this.dcPredictor[1] = value;
        this.dcPredictor[2] = value;
    }

    /** Clear only the coefficients written by the previous block. */
    _clear() {
        const written = this._written;
        const coefficients = this.coefficients;
        for (let i = 0; i < this._writtenCount; i++) coefficients[written[i]] = 0;
        this._writtenCount = 0;
        this.nonZeroCount = 0;
        this.lastNonZero = -1;
    }

    _store(position, value) {
        this.coefficients[position] = value;
        this._written[this._writtenCount++] = position;
        if (value !== 0) {
            this.nonZeroCount++;
            if (position > this.lastNonZero) this.lastNonZero = position;
        }
    }

    /**
     * Decode one intra block.
     *
     * @param {BitReader} reader
     * @param {number} blockIndex 0..5
     * @param {object} picture PictureState
     * @param {Uint8Array} quantiserMatrix in RASTER order
     * @param {number} quantiserScaleCode
     * @returns {Int16Array} dequantised coefficients in raster order
     */
    decodeIntra(reader, blockIndex, picture, quantiserMatrix, quantiserScaleCode) {
        this._clear();

        const component = BLOCK_COLOUR_COMPONENT[blockIndex];
        const isLuma = component === 0;

        // --- DC coefficient -------------------------------------------------------------
        const sizeTable = isLuma ? VLC_DCT_DC_SIZE_LUMINANCE : VLC_DCT_DC_SIZE_CHROMINANCE;
        const size = sizeTable.decodeOrThrow(reader, 'dct_dc_size');

        let differential = 0;
        if (size > 0) {
            const value = reader.read(size);
            const halfRange = 1 << (size - 1);
            // Values below half range represent negatives, offset rather than two's
            // complement, so this is not a plain sign extension.
            differential = value >= halfRange ? value : value - (1 << size) + 1;
        }

        const dc = this.dcPredictor[component] + differential;
        this.dcPredictor[component] = dc;

        // The intra DC is scaled only by the precision multiplier: no quantiser matrix and
        // no quantiser scale are involved.
        const intraDcMultiplier = 8 >> picture.intraDcPrecision;
        this._store(0, clampCoefficient(dc * intraDcMultiplier));

        // --- AC coefficients ------------------------------------------------------------
        // Table B.15 is used only for intra blocks with intra_vlc_format set; everything
        // else uses B.14.
        const table = picture.intraVlcFormat ? VLC_DCT_COEFF_TABLE1 : VLC_DCT_COEFF_TABLE0;
        const scale = quantiserScale(quantiserScaleCode, picture.qScaleType);

        this._decodeCoefficients(reader, table, picture, quantiserMatrix, scale, true, 1);
        this._applyMismatchControl();
        return this.coefficients;
    }

    /**
     * Decode one non-intra block.
     *
     * Non-intra blocks always use Table B.14, whatever intra_vlc_format says.
     */
    decodeNonIntra(reader, picture, quantiserMatrix, quantiserScaleCode) {
        this._clear();
        const scale = quantiserScale(quantiserScaleCode, picture.qScaleType);
        this._decodeCoefficients(
            reader,
            VLC_DCT_COEFF_TABLE0,
            picture,
            quantiserMatrix,
            scale,
            false,
            0
        );
        this._applyMismatchControl();
        return this.coefficients;
    }

    /**
     * Shared run/level loop.
     * @param {boolean} isIntra selects the dequantisation formula
     * @param {number} startIndex 1 for intra (DC handled separately), 0 for non-intra
     */
    _decodeCoefficients(reader, table, picture, quantiserMatrix, scale, isIntra, startIndex) {
        const scan = picture.alternateScan ? SCAN_ALTERNATE : SCAN_ZIGZAG;
        let index = startIndex;
        let first = !isIntra;

        for (;;) {
            // The first coefficient of a non-intra block uses a modified table where a
            // leading '1' means run 0 level 1 rather than end of block. Intra blocks never
            // hit this: their first coefficient is the DC, decoded above.
            const activeTable =
                first && table === VLC_DCT_COEFF_TABLE0 ? VLC_DCT_COEFF_TABLE0_FIRST : table;
            first = false;

            const symbol = activeTable.decode(reader);

            if (symbol === VLC_END_OF_BLOCK) return;
            if (symbol === VLC_INVALID) {
                throw new BitstreamError('invalid DCT coefficient code', reader.byteOffset);
            }

            let run;
            let signedLevel;

            if (symbol === VLC_ESCAPE) {
                // MPEG-2 escape coding: a 6-bit run then a 12-bit two's complement level.
                // MPEG-1's double-escape form does not exist here, and using it desyncs on
                // the first large coefficient, which means the first detailed picture.
                run = reader.read(6);
                signedLevel = reader.readSigned(12);
                if (signedLevel === COEFF_MIN) {
                    throw new BitstreamError(
                        'escape level -2048 is forbidden',
                        reader.byteOffset
                    );
                }
            } else {
                run = vlcRun(symbol);
                const level = vlcLevel(symbol);
                signedLevel = reader.read1() ? -level : level;
            }

            // run counts the zero coefficients skipped over, so advance past them first.
            index += run;
            if (index > 63) {
                throw new BitstreamError(
                    `DCT coefficient index ${index} out of range`,
                    reader.byteOffset
                );
            }

            const position = scan[index];
            const weight = quantiserMatrix[position];

            let value;
            if (isIntra) {
                // Truncation toward zero, NOT an arithmetic shift. `>> 5` rounds toward
                // negative infinity and is wrong for every negative coefficient; it biases
                // roughly half of all coefficients by one step, which reads as slight extra
                // noise on an intra picture and becomes visible drift across a GOP.
                value = ((signedLevel * weight * scale * 2) / 32) | 0;
            } else {
                // The non-intra formula carries a sign-dependent term that the intra one
                // does not.
                const sign = signedLevel > 0 ? 1 : -1;
                value = (((2 * signedLevel + sign) * weight * scale) / 32) | 0;
            }

            this._store(position, clampCoefficient(value));
            index++;
        }
    }

    /**
     * Mismatch control.
     *
     * MPEG-2 requires that the sum of the 64 dequantised coefficients be odd. If it is
     * even, the low bit of the coefficient at raster position (7,7) is toggled.
     *
     * Two things this is NOT:
     *
     *  - It is not MPEG-1's "oddification", where every coefficient is nudged toward zero
     *    if even. Applying that here corrupts roughly half of all coefficients.
     *  - It is not a subtraction. XOR and subtract differ for negative values in two's
     *    complement, and coefficients are frequently negative.
     *
     * Omitting this entirely is close to invisible on a single intra picture and severe
     * across a long predicted chain, which is exactly why the drift test exists.
     *
     * Position (7,7) is index 63 in raster order. It happens to be the last entry of both
     * scan orders, so "toggle the last coefficient" is accidentally correct, but stating it
     * in raster terms keeps it correct if the code is ever restructured.
     */
    _applyMismatchControl() {
        const coefficients = this.coefficients;
        // The parity of a sum is the XOR of the low bits, so only odd values contribute.
        let parity = 0;
        for (let i = 0; i < 64; i++) parity ^= coefficients[i] & 1;

        if (parity === 0) {
            const before = coefficients[63];
            const after = before ^ 1;
            coefficients[63] = after;

            // Keep the sparse-clear bookkeeping and the IDCT hints honest.
            if (before === 0 && after !== 0) {
                this._written[this._writtenCount++] = 63;
                this.nonZeroCount++;
                if (this.lastNonZero < 63) this.lastNonZero = 63;
            } else if (before !== 0 && after === 0) {
                this.nonZeroCount--;
                if (this.lastNonZero === 63) {
                    let last = -1;
                    for (let i = 62; i >= 0; i--) {
                        if (coefficients[i] !== 0) {
                            last = i;
                            break;
                        }
                    }
                    this.lastNonZero = last;
                }
            }
        }
    }
}

function clampCoefficient(value) {
    if (value < COEFF_MIN) return COEFF_MIN;
    if (value > COEFF_MAX) return COEFF_MAX;
    return value;
}

export { clampCoefficient, COEFF_MIN, COEFF_MAX };
