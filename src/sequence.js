// Sequence layer: sequence_header, sequence_extension, sequence_display_extension and
// quant_matrix_extension.
//
// SequenceState accumulates configuration across those headers and persists until the next
// sequence header. A stream may repeat sequence headers periodically (every GOP is common,
// to allow random access), so parsing must be idempotent and must handle values changing
// mid-stream.

import { BitstreamError, UnsupportedStreamError } from './errors.js';
import {
    ASPECT_RATIO_TABLE,
    CHROMA_420,
    CHROMA_FORMAT_NAME,
    FRAME_RATE_TABLE,
    LEVEL_NAME,
    MAX_FRAME_DIMENSION,
    PROFILE_MAIN,
    PROFILE_NAME,
    PROFILE_SIMPLE,
} from './constants.js';
import {
    DEFAULT_INTRA_QUANTISER_MATRIX_RASTER,
    DEFAULT_NON_INTRA_QUANTISER_MATRIX_RASTER,
    dezigzag,
} from './tables.js';

/** Read a 64-entry quantiser matrix and convert it from transmitted order to raster order. */
function readQuantiserMatrix(reader, out) {
    // Transmitted in zigzag order ALWAYS, regardless of the picture's alternate_scan flag.
    const zigzag = new Uint8Array(64);
    for (let i = 0; i < 64; i++) zigzag[i] = reader.read(8);
    return dezigzag(zigzag, out);
}

export class SequenceState {
    constructor() {
        // Set once a sequence header has been seen.
        this.hasHeader = false;
        // Set once a sequence extension has been seen. Its absence means MPEG-1.
        this.isMpeg2 = false;

        this.width = 0;
        this.height = 0;
        this.aspectRatioCode = 0;
        this.frameRateCode = 0;
        this.bitRateValue = 0;
        this.vbvBufferSizeValue = 0;
        this.constrainedParameters = false;

        this.profile = 0;
        this.level = 0;
        this.escapedProfileLevel = false;
        this.progressiveSequence = true;
        this.chromaFormat = CHROMA_420;
        this.lowDelay = false;
        this.frameRateExtensionN = 0;
        this.frameRateExtensionD = 0;

        // Display extension. Absent in most streams.
        this.hasDisplayExtension = false;
        this.videoFormat = 5; // "unspecified"
        this.colourDescription = false;
        this.colourPrimaries = 1;
        this.transferCharacteristics = 1;
        this.matrixCoefficients = 1;
        this.displayWidth = 0;
        this.displayHeight = 0;

        // Quantiser matrices, held in RASTER order ready for dequantisation.
        this.intraQuantiserMatrix = new Uint8Array(DEFAULT_INTRA_QUANTISER_MATRIX_RASTER);
        this.nonIntraQuantiserMatrix = new Uint8Array(DEFAULT_NON_INTRA_QUANTISER_MATRIX_RASTER);
        // 4:2:0 shares the luma matrices for chroma; separate chroma matrices only carry
        // meaning at 4:2:2 and above. Parsed for correct bit consumption regardless.
        this.chromaIntraQuantiserMatrix = new Uint8Array(DEFAULT_INTRA_QUANTISER_MATRIX_RASTER);
        this.chromaNonIntraQuantiserMatrix = new Uint8Array(
            DEFAULT_NON_INTRA_QUANTISER_MATRIX_RASTER
        );
    }

    /** Macroblocks per row. */
    get mbWidth() {
        return (this.width + 15) >> 4;
    }

    /**
     * Macroblock rows in a full frame.
     *
     * An interlaced sequence must have an even number of macroblock rows, so that each
     * field gets a whole number of them. The coded frame is therefore rounded up to a
     * multiple of 32 lines rather than 16.
     *
     * The two formulas agree whenever the height is already a multiple of 32, which covers
     * 480 and 576 line content and hides the distinction on most real material. They differ
     * at, for example, 112 lines: 7 rows if treated as progressive, 8 if interlaced. Get it
     * wrong and the final slice row of every picture is rejected as out of range.
     */
    get mbHeight() {
        return this.progressiveSequence
            ? (this.height + 15) >> 4
            : 2 * ((this.height + 31) >> 5);
    }

    /** Frames per second as a number, including the MPEG-2 extension scaling. */
    get frameRate() {
        const base = FRAME_RATE_TABLE[this.frameRateCode];
        if (!base) return 0;
        const n = this.frameRateExtensionN + 1;
        const d = this.frameRateExtensionD + 1;
        return (base.num * n) / (base.den * d);
    }

    get aspectRatio() {
        return ASPECT_RATIO_TABLE[this.aspectRatioCode] || null;
    }

    get profileName() {
        return PROFILE_NAME[this.profile] || `unknown(${this.profile})`;
    }

    get levelName() {
        return LEVEL_NAME[this.level] || `unknown(${this.level})`;
    }

    /** Bitrate in bits per second, or 0 when unspecified. */
    get bitrate() {
        return this.bitRateValue * 400;
    }
}

/**
 * Parse sequence_header(), with the start code already consumed.
 */
export function parseSequenceHeader(reader, state, offset) {
    const horizontalSizeValue = reader.read(12);
    const verticalSizeValue = reader.read(12);
    if (horizontalSizeValue === 0 || verticalSizeValue === 0) {
        throw new BitstreamError(
            `invalid sequence dimensions ${horizontalSizeValue}x${verticalSizeValue}`,
            offset
        );
    }

    state.aspectRatioCode = reader.read(4);
    state.frameRateCode = reader.read(4);
    state.bitRateValue = reader.read(18);
    reader.readMarkerBit('sequence_header');
    state.vbvBufferSizeValue = reader.read(10);
    state.constrainedParameters = reader.readFlag();

    // Held separately from the final size: the sequence extension supplies high-order bits
    // that are only known once it has been parsed.
    state.horizontalSizeValue = horizontalSizeValue;
    state.verticalSizeValue = verticalSizeValue;
    state.width = horizontalSizeValue;
    state.height = verticalSizeValue;

    // A zero flag here means REVERT TO DEFAULT, not "leave unchanged". The identically
    // named flag in quant_matrix_extension means the opposite. Getting this backwards makes
    // a stream that loads a matrix once and then omits it decode with wrong contrast
    // forever after.
    if (reader.readFlag()) {
        readQuantiserMatrix(reader, state.intraQuantiserMatrix);
    } else {
        state.intraQuantiserMatrix.set(DEFAULT_INTRA_QUANTISER_MATRIX_RASTER);
    }
    if (reader.readFlag()) {
        readQuantiserMatrix(reader, state.nonIntraQuantiserMatrix);
    } else {
        state.nonIntraQuantiserMatrix.set(DEFAULT_NON_INTRA_QUANTISER_MATRIX_RASTER);
    }
    // At 4:2:0 chroma reuses the luma matrices unless a quant_matrix_extension overrides.
    state.chromaIntraQuantiserMatrix.set(state.intraQuantiserMatrix);
    state.chromaNonIntraQuantiserMatrix.set(state.nonIntraQuantiserMatrix);

    state.hasHeader = true;
    return state;
}

/**
 * Parse sequence_extension(), with the extension start code and its 4-bit identifier
 * already consumed.
 */
export function parseSequenceExtension(reader, state, offset) {
    if (!state.hasHeader) {
        throw new BitstreamError('sequence extension before any sequence header', offset);
    }

    const profileAndLevel = reader.read(8);
    // The top bit is an escape flag for profiles outside the basic set.
    state.escapedProfileLevel = (profileAndLevel & 0x80) !== 0;
    state.profile = (profileAndLevel >> 4) & 0x07;
    state.level = profileAndLevel & 0x0f;

    state.progressiveSequence = reader.readFlag();
    state.chromaFormat = reader.read(2);
    const horizontalSizeExtension = reader.read(2);
    const verticalSizeExtension = reader.read(2);
    const bitRateExtension = reader.read(12);
    reader.readMarkerBit('sequence_extension');
    const vbvBufferSizeExtension = reader.read(8);
    state.lowDelay = reader.readFlag();
    state.frameRateExtensionN = reader.read(2);
    state.frameRateExtensionD = reader.read(5);

    // MPEG-1 has no extension bits; these widen the sizes beyond 12 bits.
    state.width = (horizontalSizeExtension << 12) | state.horizontalSizeValue;
    state.height = (verticalSizeExtension << 12) | state.verticalSizeValue;
    state.bitRateValue = (bitRateExtension << 18) | state.bitRateValue;
    state.vbvBufferSizeValue = (vbvBufferSizeExtension << 10) | state.vbvBufferSizeValue;

    state.isMpeg2 = true;
    return state;
}

/** Parse sequence_display_extension(), identifier already consumed. */
export function parseSequenceDisplayExtension(reader, state) {
    state.videoFormat = reader.read(3);
    state.colourDescription = reader.readFlag();
    if (state.colourDescription) {
        state.colourPrimaries = reader.read(8);
        state.transferCharacteristics = reader.read(8);
        state.matrixCoefficients = reader.read(8);
    }
    state.displayWidth = reader.read(14);
    reader.readMarkerBit('sequence_display_extension');
    state.displayHeight = reader.read(14);
    state.hasDisplayExtension = true;
    return state;
}

/**
 * Parse quant_matrix_extension(), identifier already consumed.
 *
 * Note the flag semantics are the OPPOSITE of the sequence header: a zero here means
 * "unchanged", not "revert to default".
 *
 * A loaded luma matrix REPLACES the chroma matrix too. The spec states it for 4:2:2 and
 * 4:4:4 ("the new values shall be used for both the luminance intra matrix and the
 * chrominance intra matrix"), and at 4:2:0 it is unavoidable, because there
 * load_chroma_intra_quantiser_matrix shall be zero and so a separate chroma matrix can
 * never be loaded at all: the luma matrix is the only matrix there is.
 *
 * Leaving the chroma copies behind here is a nasty defect. Luma decodes perfectly while
 * chroma dequantises against a stale matrix, so the picture keeps its detail and only
 * colour drifts, by an amount too small to look like a decoder fault. The order below
 * matters as well: the chroma load comes after, because 4:2:2 and 4:4:4 are allowed to
 * override with a different matrix once this one has been applied.
 */
export function parseQuantMatrixExtension(reader, state) {
    if (reader.readFlag()) {
        readQuantiserMatrix(reader, state.intraQuantiserMatrix);
        state.chromaIntraQuantiserMatrix.set(state.intraQuantiserMatrix);
    }
    if (reader.readFlag()) {
        readQuantiserMatrix(reader, state.nonIntraQuantiserMatrix);
        state.chromaNonIntraQuantiserMatrix.set(state.nonIntraQuantiserMatrix);
    }
    if (reader.readFlag()) readQuantiserMatrix(reader, state.chromaIntraQuantiserMatrix);
    if (reader.readFlag()) readQuantiserMatrix(reader, state.chromaNonIntraQuantiserMatrix);
    return state;
}

/**
 * Reject streams this decoder does not implement, with a message that says what and why.
 *
 * Called once a sequence header and extension have both been seen. Failing loudly here is
 * the whole point: decoding an out-of-scope stream anyway produces plausible-looking
 * garbage that is far harder to diagnose than a refusal.
 */
export function validateSequence(state, offset) {
    if (!state.isMpeg2) {
        throw new UnsupportedStreamError(
            'stream appears to be MPEG-1 (no sequence extension). This decoder implements ' +
            'MPEG-2, which differs in escape coding, dequantisation and mismatch control',
            offset,
            { reason: 'mpeg1' }
        );
    }
    if (state.chromaFormat !== CHROMA_420) {
        const name = CHROMA_FORMAT_NAME[state.chromaFormat] || state.chromaFormat;
        throw new UnsupportedStreamError(
            `chroma format ${name} is not supported; this decoder implements 4:2:0 only`,
            offset,
            { reason: 'chroma', chromaFormat: state.chromaFormat }
        );
    }
    if (state.profile !== PROFILE_MAIN && state.profile !== PROFILE_SIMPLE) {
        throw new UnsupportedStreamError(
            `profile ${state.profileName} is not supported; Main and Simple only`,
            offset,
            { reason: 'profile', profile: state.profile }
        );
    }
    // Every level defined for Main Profile decodes: Low, Main, High 1440 and High all use the
    // same coding tools, and nothing in this decoder is sized to a particular level. High
    // Level is what DICOM PS3.5 8.2.6 requires (transfer syntax 1.2.840.10008.1.2.4.101),
    // Main Level what 8.2.5 requires (1.2.840.10008.1.2.4.100). Only reserved values are
    // rejected, because a level this table does not know is a header that was not understood.
    if (LEVEL_NAME[state.level] === undefined) {
        throw new UnsupportedStreamError(
            `level ${state.level} is reserved and not defined by this specification`,
            offset,
            { reason: 'level', level: state.level }
        );
    }
    // Guard the frame pool against a header asking for an absurd frame. See
    // MAX_FRAME_DIMENSION: this bounds memory, it does not check level conformance.
    if (state.width > MAX_FRAME_DIMENSION || state.height > MAX_FRAME_DIMENSION) {
        throw new UnsupportedStreamError(
            `frame size ${state.width}x${state.height} exceeds the ${MAX_FRAME_DIMENSION} ` +
            'sample limit this decoder will allocate buffers for',
            offset,
            { reason: 'size', width: state.width, height: state.height }
        );
    }
    return state;
}
