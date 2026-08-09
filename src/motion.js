// Motion vector decoding and prediction state.
//
// Vectors are coded differentially against predictors that persist across macroblocks and
// reset at well-defined points. Most of the subtle bugs in an MPEG-2 decoder live here, and
// they show up as small localised artefacts rather than obvious corruption.

import { BitstreamError } from './errors.js';
import { PICTURE_STRUCTURE_FRAME } from './constants.js';
import { VLC_DMVECTOR, VLC_MOTION_CODE } from './vlc.js';

/** mv_format values, from Tables 6-17 and 6-18. */
export const MV_FORMAT_FRAME = 0;
export const MV_FORMAT_FIELD = 1;

/** Prediction types. */
export const PREDICTION_FIELD = 1;
export const PREDICTION_FRAME = 2;
export const PREDICTION_16X8 = 3;
export const PREDICTION_DUAL_PRIME = 4;

export class MotionState {
    constructor() {
        // PMV[r][s][t]: r selects first or second vector in the macroblock, s selects
        // forward or backward, t selects horizontal or vertical. Flattened to
        // r * 4 + s * 2 + t.
        //
        // The index order is easy to transpose, and in progressive content the values are
        // often equal, which hides the mistake completely until interlaced material shows
        // up and the vertical f_code differs from the horizontal one.
        this.pmv = new Int32Array(8);

        /** Reference field parity per vector, for field prediction. */
        this.fieldSelect = new Uint8Array(4);
    }

    /** Reset every predictor to zero. */
    reset() {
        this.pmv.fill(0);
        this.fieldSelect.fill(0);
    }

    get(r, s, t) {
        return this.pmv[r * 4 + s * 2 + t];
    }

    set(r, s, t, value) {
        this.pmv[r * 4 + s * 2 + t] = value;
    }

    /**
     * When a macroblock carries only one vector for a direction, the second predictor must
     * track the first, so that a later macroblock using two vectors starts from sensible
     * values.
     */
    duplicateToSecond(s) {
        this.pmv[4 + s * 2] = this.pmv[s * 2];
        this.pmv[4 + s * 2 + 1] = this.pmv[s * 2 + 1];
    }
}

/**
 * Decode one motion vector component.
 *
 * @param {BitReader} reader
 * @param {MotionState} state
 * @param {number} r first or second vector
 * @param {number} s 0 forward, 1 backward
 * @param {number} t 0 horizontal, 1 vertical
 * @param {number} fCode f_code[s][t]
 * @param {number} mvFormat MV_FORMAT_FRAME or MV_FORMAT_FIELD
 * @param {number} pictureStructure
 * @returns {number} the reconstructed component, in field units when mv_format is field
 */
export function decodeMotionVectorComponent(
    reader,
    state,
    r,
    s,
    t,
    fCode,
    mvFormat,
    pictureStructure
) {
    if (fCode < 1 || fCode > 9) {
        // 15 means "no vectors in this direction" and must never reach here; anything else
        // outside 1..9 is reserved.
        throw new BitstreamError(`f_code ${fCode} is not usable for motion vectors`, reader.byteOffset);
    }

    const rSize = fCode - 1;
    const f = 1 << rSize;
    const high = 16 * f - 1;
    const low = -16 * f;
    const range = 32 * f;

    const motionCode = VLC_MOTION_CODE.decodeOrThrow(reader, 'motion_code');

    let delta;
    if (f === 1 || motionCode === 0) {
        delta = motionCode;
    } else {
        const residual = reader.read(rSize);
        delta = (Math.abs(motionCode) - 1) * f + residual + 1;
        if (motionCode < 0) delta = -delta;
    }

    // Predictors are always held in frame units. A field-format vector in a frame picture
    // is in field units, so the predictor is halved on the way in and doubled on the way
    // out.
    //
    // The spec's DIV truncates toward minus infinity, which is what >> does. Math.trunc
    // would round toward zero and is wrong for negative odd predictors, producing a
    // half-line vertical error that reads as smearing on interlaced content.
    const scaleForField =
        mvFormat === MV_FORMAT_FIELD && t === 1 && pictureStructure === PICTURE_STRUCTURE_FRAME;

    const prediction = scaleForField ? state.get(r, s, t) >> 1 : state.get(r, s, t);

    let vector = prediction + delta;

    // Mandatory wrap into the representable range. Without it, vectors near the boundary
    // decode to wildly wrong values, which looks like a single macroblock jumping across
    // the frame.
    if (vector < low) vector += range;
    else if (vector > high) vector -= range;

    state.set(r, s, t, scaleForField ? vector * 2 : vector);
    return vector;
}

/**
 * Read the dual-prime differential vector, which is interleaved between the two motion
 * vector components rather than appended after them.
 */
export function decodeDmvector(reader) {
    return VLC_DMVECTOR.decodeOrThrow(reader, 'dmvector');
}

/**
 * e[parity_ref][parity_pred] from Table 7-12: the correction for the vertical offset between
 * the lines of the two fields.
 *
 * A bottom field line sits one frame line BELOW the top field line of the same index.
 * Vertical vectors here are in half field lines, and one half field line is one frame line,
 * so the correction is one unit. A positive vertical vector reads from lower down (7.6.4),
 * so predicting a bottom field from a top reference reads one unit lower, and predicting a
 * top field from a bottom reference reads one unit higher.
 *
 * Getting the sign backwards displaces the opposite-parity half of every dual prime
 * prediction by two frame lines. Averaged against a correct same-parity prediction that
 * yields a soft vertical smear rather than anything that looks broken.
 */
export const E_TOP_FROM_BOTTOM = -1; // e[1][0]
export const E_BOTTOM_FROM_TOP = 1; // e[0][1]

/**
 * The specification's // operator, for a divisor of 2: integer division rounding to the
 * nearest integer, with half-integer values rounded AWAY from zero.
 *
 * Distinct from both / (truncate toward zero) and DIV (truncate toward minus infinity). All
 * three appear in this standard and mean different things, and they agree on every positive
 * even value, so a mix-up survives most testing.
 */
export function halfRoundAwayFromZero(value) {
    return value >= 0 ? (value + 1) >> 1 : -((1 - value) >> 1);
}

/**
 * Derive one component of a dual prime opposite-parity motion vector (7.6.3.6).
 *
 * The coded vector spans the distance to the same-parity reference field. The opposite
 * parity field sits at a different temporal distance, so the vector is scaled by m/2, then
 * corrected by e for the line offset between fields, then adjusted by the small differential
 * vector carried in the bitstream.
 *
 * @param {number} m field distance to the opposite parity reference, from Table 7-11
 * @param {number} e line offset correction, zero for the horizontal component
 * @param {number} dmv the decoded dmvector component, one of -1, 0, 1
 */
export function dualPrimeComponent(component, m, e, dmv) {
    return halfRoundAwayFromZero(component * m) + e + dmv;
}

/**
 * Derive chroma motion vectors for 4:2:0.
 *
 * Both components are halved with truncation TOWARD ZERO, which is not the same as an
 * arithmetic shift: -3 / 2 is -1, while -3 >> 1 is -2. Using the shift flips the half-pel
 * phase for every negative odd component, roughly a quarter of all chroma predictions, and
 * shows up as slight colour fringing on motion rather than as anything obviously broken.
 *
 * Note the asymmetry with the half-pel split further down the pipeline, which does use
 * floor. They are different operations and both are correct as written.
 */
export function chromaVector420(component) {
    return (component / 2) | 0;
}
