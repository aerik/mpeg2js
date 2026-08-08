// Slice and macroblock layer.
//
// A slice is an independently decodable run of macroblocks within one macroblock row.
// Predictors reset at every slice start, which is what makes error recovery possible.

import { BitstreamError } from './errors.js';
import {
    PICTURE_STRUCTURE_FRAME,
    PICTURE_TYPE_B,
    PICTURE_TYPE_I,
    PICTURE_TYPE_P,
    SLICE_START_CODE_MAX,
} from './constants.js';
import {
    MB_INTRA,
    MB_MOTION_BACKWARD,
    MB_MOTION_FORWARD,
    MB_PATTERN,
    MB_QUANT,
    VLC_CODED_BLOCK_PATTERN,
    VLC_MACROBLOCK_ADDRESS_INCREMENT,
    VLC_MACROBLOCK_ESCAPE,
    VLC_MACROBLOCK_TYPE_B,
    VLC_MACROBLOCK_TYPE_I,
    VLC_MACROBLOCK_TYPE_P,
} from './vlc.js';
import { idct } from './idct.js';
import { BlockDecoder } from './block.js';
import {
    MV_FORMAT_FIELD,
    MV_FORMAT_FRAME,
    MotionState,
    chromaVector420,
    decodeMotionVectorComponent,
} from './motion.js';
import { addResidual, addResidualField, averageBlocks, predictBlock } from './mc.js';

/** Blocks per macroblock at 4:2:0. */
const BLOCK_COUNT = 6;

/** Position of each luma block within the 16x16 macroblock. */
const LUMA_BLOCK_X = [0, 8, 0, 8];
const LUMA_BLOCK_Y = [0, 0, 8, 8];

/** frame_motion_type codes (Table 6-17). */
const FRAME_MOTION_FIELD = 1;
const FRAME_MOTION_FRAME = 2;
const FRAME_MOTION_DUAL_PRIME = 3;

function macroblockTypeTable(codingType) {
    switch (codingType) {
        case PICTURE_TYPE_I:
            return VLC_MACROBLOCK_TYPE_I;
        case PICTURE_TYPE_P:
            return VLC_MACROBLOCK_TYPE_P;
        case PICTURE_TYPE_B:
            return VLC_MACROBLOCK_TYPE_B;
        default:
            return null;
    }
}

export class SliceDecoder {
    constructor() {
        this.blocks = new BlockDecoder();
        this.motion = new MotionState();
        /** IDCT output for one block. */
        this.samples = new Int16Array(64);

        // Scratch for the second direction of a bidirectional prediction. Preallocated so
        // the macroblock path allocates nothing.
        this.lumaTemp = new Uint8Array(16 * 16);
        this.chromaTemp = new Uint8Array(8 * 8 * 2);

        this.quantiserScaleCode = 1;
        this.macroblocksDecoded = 0;
        this.skippedMacroblocks = 0;

        // Retained across macroblocks so a skipped B macroblock can repeat them.
        this._lastType = 0;
    }

    /**
     * @param {BitReader} reader positioned just past the slice start code
     * @param {number} sliceStartCode carries the macroblock row
     * @param {object} sequence SequenceState
     * @param {object} picture PictureState
     * @param {Frame} frame target
     * @param {{forward: Frame|null, backward: Frame|null}} references
     */
    decodeSlice(reader, sliceStartCode, sequence, picture, frame, references) {
        if (sliceStartCode < 1 || sliceStartCode > SLICE_START_CODE_MAX) {
            throw new BitstreamError(`invalid slice start code ${sliceStartCode}`, reader.byteOffset);
        }

        // The row comes from the start code rather than a running counter. Trusting it lets
        // a decoder recover from a lost slice instead of shifting every later macroblock.
        const mbRow = sliceStartCode - 1;
        if (mbRow >= sequence.mbHeight) {
            throw new BitstreamError(
                `slice row ${mbRow} beyond picture height ${sequence.mbHeight}`,
                reader.byteOffset
            );
        }

        this._readSliceHeader(reader, sequence);

        // Everything resets at a slice boundary.
        this.blocks.resetDcPredictors(picture.intraDcPrecision);
        this.motion.reset();
        this._lastType = 0;

        const mbWidth = sequence.mbWidth;
        let address = mbRow * mbWidth - 1;
        let first = true;

        const typeTable = macroblockTypeTable(picture.codingType);
        if (!typeTable) {
            throw new BitstreamError(
                `unsupported picture_coding_type ${picture.codingType}`,
                reader.byteOffset
            );
        }

        // A slice ends when the next 23 bits are zero, being the start of the following
        // start code prefix possibly preceded by stuffing. Testing atStartCode() instead
        // does not work: it peeks from the current bit position, and inside slice data the
        // reader is almost never byte aligned, so the test never fires and the loop devours
        // the following slices as macroblock data.
        const maxMacroblocks = mbWidth + 1;
        let decodedHere = 0;

        // The 23-zero test is the terminator; the bits-remaining test only stops a runaway
        // at end of data. It must NOT require 23 bits to be available: a stream that ends
        // without a sequence_end_code has only a few bits of byte-alignment padding after
        // its final macroblock, and demanding 23 silently drops the last macroblocks of the
        // last picture. Past the end the reader zero-pads, so peek(23) returns 0 and the
        // loop exits on its own.
        while (reader.bitsRemaining > 0 && reader.peek(23) !== 0) {
            if (++decodedHere > maxMacroblocks) {
                throw new BitstreamError(
                    `slice at row ${mbRow} produced more than ${mbWidth} macroblocks; lost sync`,
                    reader.byteOffset
                );
            }

            let increment = 0;
            for (;;) {
                const value = VLC_MACROBLOCK_ADDRESS_INCREMENT.decodeOrThrow(
                    reader,
                    'macroblock_address_increment'
                );
                if (value === VLC_MACROBLOCK_ESCAPE) {
                    increment += 33;
                    continue;
                }
                increment += value;
                break;
            }

            if (first) {
                // A gap on the first macroblock does NOT mean skipped macroblocks: the
                // slice simply starts partway into the row and anything before it is absent
                // rather than predicted.
                address += increment;
                first = false;
            } else {
                const skipped = increment - 1;
                if (skipped > 0) {
                    if (picture.codingType === PICTURE_TYPE_I) {
                        throw new BitstreamError(
                            'skipped macroblocks are not permitted in I pictures',
                            reader.byteOffset
                        );
                    }
                    this._skipMacroblocks(
                        address + 1,
                        skipped,
                        sequence,
                        picture,
                        frame,
                        references,
                        reader
                    );
                    this.skippedMacroblocks += skipped;
                }
                address += increment;
            }

            if (address >= mbWidth * sequence.mbHeight) {
                throw new BitstreamError(
                    `macroblock address ${address} out of range`,
                    reader.byteOffset
                );
            }

            this._decodeMacroblock(reader, typeTable, address, sequence, picture, frame, references);
            this.macroblocksDecoded++;
        }

        return address;
    }

    /**
     * Slice header.
     *
     * The final extra_bit_slice is read unconditionally, OUTSIDE the optional group above
     * it. Reading it inside, or skipping it, desynchronises every slice in the stream.
     */
    _readSliceHeader(reader, sequence) {
        // Present only for pictures taller than Main Level allows; parsed so the layout
        // stays correct if one ever appears.
        if (sequence.height > 2800) reader.read(3);

        this.quantiserScaleCode = reader.read(5);
        if (this.quantiserScaleCode === 0) {
            throw new BitstreamError('quantiser_scale_code 0 is not valid', reader.byteOffset);
        }

        if (reader.peek(1) === 1) {
            reader.read(1); // intra_slice_flag
            reader.read(1); // intra_slice
            reader.read(7); // reserved_bits
            let guard = 0;
            while (reader.peek(1) === 1) {
                reader.read(1); // extra_bit_slice
                reader.read(8); // extra_information_slice
                if (++guard > 4096) {
                    throw new BitstreamError(
                        'runaway extra_information_slice; lost sync',
                        reader.byteOffset
                    );
                }
            }
        }
        reader.read(1); // extra_bit_slice, always present
    }

    _decodeMacroblock(reader, typeTable, address, sequence, picture, frame, references) {
        const type = typeTable.decodeOrThrow(reader, 'macroblock_type');
        this._lastType = type;

        const isIntra = (type & MB_INTRA) !== 0;
        const hasPattern = (type & MB_PATTERN) !== 0;
        const hasForward = (type & MB_MOTION_FORWARD) !== 0;
        const hasBackward = (type & MB_MOTION_BACKWARD) !== 0;

        // frame_motion_type and field_motion_type are absent when frame_pred_frame_dct is
        // set, and frame-based prediction is implied. Reading them unconditionally
        // desynchronises the whole picture.
        let motionType = FRAME_MOTION_FRAME;
        if (!picture.isFramePicture) {
            if (hasForward || hasBackward) {
                reader.read(2);
                throw new BitstreamError(
                    'field pictures are not implemented yet (M6)',
                    reader.byteOffset
                );
            }
        } else if (!picture.framePredFrameDct && (hasForward || hasBackward)) {
            motionType = reader.read(2);
        }

        let dctType = 0;
        if (picture.isFramePicture && !picture.framePredFrameDct && (isIntra || hasPattern)) {
            dctType = reader.read1();
        }

        if (type & MB_QUANT) {
            const code = reader.read(5);
            if (code === 0) {
                throw new BitstreamError('quantiser_scale_code 0 is not valid', reader.byteOffset);
            }
            // A new quantiser scale persists for the rest of the slice.
            this.quantiserScaleCode = code;
        }

        if (isIntra) {
            if (picture.concealmentMotionVectors) {
                // An intra macroblock carries a motion vector that a decoder may use to
                // conceal damage. We do not conceal, but the vector still has to be parsed
                // or the bitstream desynchronises, and the predictors still have to be
                // updated because later macroblocks code against them.
                //
                // No motion type field is present: the condition for reading one is
                // motion_forward or motion_backward, and both are zero for an intra
                // macroblock. Frame-based prediction is implied in a frame picture.
                const structure = picture.pictureStructure;
                decodeMotionVectorComponent(
                    reader, this.motion, 0, 0, 0, picture.fCode[0][0], MV_FORMAT_FRAME, structure
                );
                decodeMotionVectorComponent(
                    reader, this.motion, 0, 0, 1, picture.fCode[0][1], MV_FORMAT_FRAME, structure
                );
                this.motion.duplicateToSecond(0);
                reader.readMarkerBit('concealment motion vector');
            } else {
                // Without concealment vectors an intra macroblock resets the predictors.
                this.motion.reset();
            }
            this._decodeIntraMacroblock(reader, address, sequence, picture, frame, dctType);
            return;
        }

        if (motionType === FRAME_MOTION_DUAL_PRIME) {
            throw new BitstreamError(
                'dual-prime prediction is not implemented yet',
                reader.byteOffset
            );
        }

        if (motionType === FRAME_MOTION_FIELD) {
            this._decodeFieldInFrameMacroblock(
                reader, address, sequence, picture, frame, references,
                hasForward, hasBackward, hasPattern, dctType
            );
            return;
        }

        this._decodePredictedMacroblock(
            reader,
            address,
            sequence,
            picture,
            frame,
            references,
            hasForward,
            hasBackward,
            hasPattern,
            dctType
        );
    }

    _decodePredictedMacroblock(
        reader,
        address,
        sequence,
        picture,
        frame,
        references,
        hasForward,
        hasBackward,
        hasPattern,
        dctType
    ) {
        const motion = this.motion;

        let forwardX = 0;
        let forwardY = 0;
        let backwardX = 0;
        let backwardY = 0;

        // In a P picture every non-intra macroblock predicts from the forward reference.
        // macroblock_motion_forward=0 does not mean "no prediction": it means the vector is
        // zero and the predictors reset. Treating it as no prediction leaves the recycled
        // frame's stale contents in place, which wrecks the picture from the first P frame
        // onward while intra pictures still look perfect.
        const isPPicture = picture.codingType === PICTURE_TYPE_P;
        const predictForward = hasForward || isPPicture;

        if (hasForward) {
            forwardX = decodeMotionVectorComponent(
                reader, motion, 0, 0, 0, picture.fCode[0][0], MV_FORMAT_FRAME, picture.pictureStructure
            );
            forwardY = decodeMotionVectorComponent(
                reader, motion, 0, 0, 1, picture.fCode[0][1], MV_FORMAT_FRAME, picture.pictureStructure
            );
            motion.duplicateToSecond(0);
        } else if (isPPicture) {
            motion.reset();
        }

        if (hasBackward) {
            backwardX = decodeMotionVectorComponent(
                reader, motion, 0, 1, 0, picture.fCode[1][0], MV_FORMAT_FRAME, picture.pictureStructure
            );
            backwardY = decodeMotionVectorComponent(
                reader, motion, 0, 1, 1, picture.fCode[1][1], MV_FORMAT_FRAME, picture.pictureStructure
            );
            motion.duplicateToSecond(1);
        }

        let cbp = 0;
        if (hasPattern) {
            cbp = VLC_CODED_BLOCK_PATTERN.decodeOrThrow(reader, 'coded_block_pattern');
        }

        this._formPrediction(
            address, sequence, frame, references,
            predictForward, hasBackward, forwardX, forwardY, backwardX, backwardY
        );

        // A non-intra macroblock resets the intra DC predictors.
        this.blocks.resetDcPredictors(picture.intraDcPrecision);

        if (!hasPattern) return;

        const mbX = (address % sequence.mbWidth) * 16;
        const mbY = Math.floor(address / sequence.mbWidth) * 16;

        for (let blockIndex = 0; blockIndex < BLOCK_COUNT; blockIndex++) {
            // cbp bit 5 selects block 0 and bit 0 selects block 5.
            if ((cbp & (1 << (5 - blockIndex))) === 0) continue;

            const isLuma = blockIndex < 4;
            const matrix = isLuma
                ? sequence.nonIntraQuantiserMatrix
                : sequence.chromaNonIntraQuantiserMatrix;

            const coefficients = this.blocks.decodeNonIntra(
                reader, picture, matrix, this.quantiserScaleCode
            );
            idct(coefficients, this.samples, this.blocks.nonZeroCount, this.blocks.lastNonZero);

            if (isLuma) {
                const x = mbX + LUMA_BLOCK_X[blockIndex];
                if (dctType === 0) {
                    const y = mbY + LUMA_BLOCK_Y[blockIndex];
                    addResidual(frame.y, frame.lumaOffset(x, y), frame.lumaStride, this.samples);
                } else {
                    const fieldOffset = blockIndex >= 2 ? 1 : 0;
                    addResidualField(
                        frame.y,
                        frame.lumaOffset(x, mbY + fieldOffset),
                        frame.lumaStride,
                        this.samples
                    );
                }
            } else {
                const plane = blockIndex === 4 ? frame.cb : frame.cr;
                addResidual(
                    plane,
                    frame.chromaOffset(mbX >> 1, mbY >> 1),
                    frame.chromaStride,
                    this.samples
                );
            }
        }
    }

    /**
     * Field-based prediction inside a frame picture (frame_motion_type = 01).
     *
     * Two vectors: the first predicts the macroblock's top-field lines (frame rows 0, 2,
     * ... 14) and the second its bottom-field lines (rows 1, 3, ... 15). Each prediction is
     * 16 samples wide by 8 field lines tall.
     *
     * This is NOT the same thing as 16x8 motion compensation in a field picture, which
     * splits a macroblock into upper and lower halves. Conflating the two is a real design
     * hazard, so they are named differently and handled separately.
     *
     * motion_vertical_field_select chooses the parity of the REFERENCE field, independently
     * of which destination field the vector serves: a vector writing the top field may
     * legitimately read the bottom field of the reference.
     */
    _decodeFieldInFrameMacroblock(
        reader, address, sequence, picture, frame, references,
        hasForward, hasBackward, hasPattern, dctType
    ) {
        const motion = this.motion;
        const structure = picture.pictureStructure;

        // Two vectors per direction, each preceded by its reference field selector.
        const forwardSelect = [0, 0];
        const backwardSelect = [0, 0];
        const forwardX = [0, 0];
        const forwardY = [0, 0];
        const backwardX = [0, 0];
        const backwardY = [0, 0];

        if (hasForward) {
            for (let r = 0; r < 2; r++) {
                forwardSelect[r] = reader.read1();
                forwardX[r] = decodeMotionVectorComponent(
                    reader, motion, r, 0, 0, picture.fCode[0][0], MV_FORMAT_FIELD, structure
                );
                forwardY[r] = decodeMotionVectorComponent(
                    reader, motion, r, 0, 1, picture.fCode[0][1], MV_FORMAT_FIELD, structure
                );
            }
        }
        if (hasBackward) {
            for (let r = 0; r < 2; r++) {
                backwardSelect[r] = reader.read1();
                backwardX[r] = decodeMotionVectorComponent(
                    reader, motion, r, 1, 0, picture.fCode[1][0], MV_FORMAT_FIELD, structure
                );
                backwardY[r] = decodeMotionVectorComponent(
                    reader, motion, r, 1, 1, picture.fCode[1][1], MV_FORMAT_FIELD, structure
                );
            }
        }

        let cbp = 0;
        if (hasPattern) {
            cbp = VLC_CODED_BLOCK_PATTERN.decodeOrThrow(reader, 'coded_block_pattern');
        }

        const predictForward = hasForward || picture.codingType === PICTURE_TYPE_P;
        const mbX = (address % sequence.mbWidth) * 16;
        const mbY = Math.floor(address / sequence.mbWidth) * 16;

        for (let field = 0; field < 2; field++) {
            const useBoth = predictForward && hasBackward;
            if (predictForward) {
                this._predictField(
                    frame, references.forward, mbX, mbY, field,
                    forwardSelect[field], forwardX[field], forwardY[field], false
                );
            }
            if (hasBackward) {
                this._predictField(
                    frame, references.backward, mbX, mbY, field,
                    backwardSelect[field], backwardX[field], backwardY[field], useBoth
                );
            }
            if (useBoth) {
                this._averageField(frame, mbX, mbY, field);
            }
        }

        this.blocks.resetDcPredictors(picture.intraDcPrecision);
        if (!hasPattern) return;

        this._addResidualBlocks(reader, sequence, picture, frame, cbp, mbX, mbY, dctType);
    }

    /** Predict one field of a macroblock from a reference field. */
    _predictField(frame, reference, mbX, mbY, destField, refParity, mvX, mvY, toTemp) {
        if (!reference) throw new BitstreamError('field prediction with no reference frame');

        const lumaStride = frame.lumaStride;
        const chromaStride = frame.chromaStride;

        // Rows of one field are every other frame row, so the stride doubles and the origin
        // shifts by one row for the bottom field.
        const refLumaOrigin = reference.lumaOrigin + (refParity ? reference.lumaStride : 0);
        const refChromaOrigin = reference.chromaOrigin + (refParity ? reference.chromaStride : 0);

        const chromaMvX = chromaVector420(mvX);
        const chromaMvY = chromaVector420(mvY);

        // Field coordinates: half the frame row, since a field holds every other row.
        const fieldY = mbY >> 1;
        const chromaFieldY = mbY >> 2;
        const cx = mbX >> 1;

        if (toTemp) {
            predictBlock(this.lumaTemp, destField * 8 * 16, 16, reference.y, refLumaOrigin, reference.lumaStride * 2, mbX, fieldY, 16, 8, mvX, mvY);
            predictBlock(this.chromaTemp, destField * 4 * 8, 8, reference.cb, refChromaOrigin, reference.chromaStride * 2, cx, chromaFieldY, 8, 4, chromaMvX, chromaMvY);
            predictBlock(this.chromaTemp, 64 + destField * 4 * 8, 8, reference.cr, refChromaOrigin, reference.chromaStride * 2, cx, chromaFieldY, 8, 4, chromaMvX, chromaMvY);
            return;
        }

        predictBlock(frame.y, frame.lumaOffset(mbX, mbY + destField), lumaStride * 2, reference.y, refLumaOrigin, reference.lumaStride * 2, mbX, fieldY, 16, 8, mvX, mvY);
        predictBlock(frame.cb, frame.chromaOffset(cx, (mbY >> 1) + destField), chromaStride * 2, reference.cb, refChromaOrigin, reference.chromaStride * 2, cx, chromaFieldY, 8, 4, chromaMvX, chromaMvY);
        predictBlock(frame.cr, frame.chromaOffset(cx, (mbY >> 1) + destField), chromaStride * 2, reference.cr, refChromaOrigin, reference.chromaStride * 2, cx, chromaFieldY, 8, 4, chromaMvX, chromaMvY);
    }

    _averageField(frame, mbX, mbY, destField) {
        const cx = mbX >> 1;
        averageBlocks(frame.y, frame.lumaOffset(mbX, mbY + destField), frame.lumaStride * 2, this.lumaTemp, destField * 8 * 16, 16, 16, 8);
        averageBlocks(frame.cb, frame.chromaOffset(cx, (mbY >> 1) + destField), frame.chromaStride * 2, this.chromaTemp, destField * 4 * 8, 8, 8, 4);
        averageBlocks(frame.cr, frame.chromaOffset(cx, (mbY >> 1) + destField), frame.chromaStride * 2, this.chromaTemp, 64 + destField * 4 * 8, 8, 8, 4);
    }

    /** Decode the coded blocks of a predicted macroblock and add them to the prediction. */
    _addResidualBlocks(reader, sequence, picture, frame, cbp, mbX, mbY, dctType) {
        for (let blockIndex = 0; blockIndex < BLOCK_COUNT; blockIndex++) {
            // cbp bit 5 selects block 0 and bit 0 selects block 5.
            if ((cbp & (1 << (5 - blockIndex))) === 0) continue;

            const isLuma = blockIndex < 4;
            const matrix = isLuma
                ? sequence.nonIntraQuantiserMatrix
                : sequence.chromaNonIntraQuantiserMatrix;

            const coefficients = this.blocks.decodeNonIntra(
                reader, picture, matrix, this.quantiserScaleCode
            );
            idct(coefficients, this.samples, this.blocks.nonZeroCount, this.blocks.lastNonZero);

            if (isLuma) {
                const x = mbX + LUMA_BLOCK_X[blockIndex];
                if (dctType === 0) {
                    const y = mbY + LUMA_BLOCK_Y[blockIndex];
                    addResidual(frame.y, frame.lumaOffset(x, y), frame.lumaStride, this.samples);
                } else {
                    const fieldOffset = blockIndex >= 2 ? 1 : 0;
                    addResidualField(
                        frame.y,
                        frame.lumaOffset(x, mbY + fieldOffset),
                        frame.lumaStride,
                        this.samples
                    );
                }
            } else {
                const plane = blockIndex === 4 ? frame.cb : frame.cr;
                addResidual(
                    plane,
                    frame.chromaOffset(mbX >> 1, mbY >> 1),
                    frame.chromaStride,
                    this.samples
                );
            }
        }
    }

    /** Build the prediction for a whole macroblock into the target frame. */
    _formPrediction(
        address, sequence, frame, references,
        hasForward, hasBackward, forwardX, forwardY, backwardX, backwardY
    ) {
        const mbX = (address % sequence.mbWidth) * 16;
        const mbY = Math.floor(address / sequence.mbWidth) * 16;
        const cx = mbX >> 1;
        const cy = mbY >> 1;

        const forward = references.forward;
        const backward = references.backward;

        if (hasForward && !forward) {
            throw new BitstreamError('forward prediction with no reference frame');
        }
        if (hasBackward && !backward) {
            throw new BitstreamError('backward prediction with no reference frame');
        }

        const useBoth = hasForward && hasBackward;

        if (hasForward) {
            this._predictInto(frame, forward, mbX, mbY, cx, cy, forwardX, forwardY, false);
        }
        if (hasBackward) {
            this._predictInto(frame, backward, mbX, mbY, cx, cy, backwardX, backwardY, useBoth);
        }

        if (useBoth) {
            // Each direction is interpolated independently and only then averaged.
            averageBlocks(frame.y, frame.lumaOffset(mbX, mbY), frame.lumaStride, this.lumaTemp, 0, 16, 16, 16);
            averageBlocks(frame.cb, frame.chromaOffset(cx, cy), frame.chromaStride, this.chromaTemp, 0, 8, 8, 8);
            averageBlocks(frame.cr, frame.chromaOffset(cx, cy), frame.chromaStride, this.chromaTemp, 64, 8, 8, 8);
        }
    }

    /** @param {boolean} toTemp write into scratch instead of the frame, for averaging */
    _predictInto(frame, reference, mbX, mbY, cx, cy, mvX, mvY, toTemp) {
        const chromaMvX = chromaVector420(mvX);
        const chromaMvY = chromaVector420(mvY);

        if (toTemp) {
            predictBlock(this.lumaTemp, 0, 16, reference.y, reference.lumaOrigin, reference.lumaStride, mbX, mbY, 16, 16, mvX, mvY);
            predictBlock(this.chromaTemp, 0, 8, reference.cb, reference.chromaOrigin, reference.chromaStride, cx, cy, 8, 8, chromaMvX, chromaMvY);
            predictBlock(this.chromaTemp, 64, 8, reference.cr, reference.chromaOrigin, reference.chromaStride, cx, cy, 8, 8, chromaMvX, chromaMvY);
            return;
        }

        predictBlock(frame.y, frame.lumaOffset(mbX, mbY), frame.lumaStride, reference.y, reference.lumaOrigin, reference.lumaStride, mbX, mbY, 16, 16, mvX, mvY);
        predictBlock(frame.cb, frame.chromaOffset(cx, cy), frame.chromaStride, reference.cb, reference.chromaOrigin, reference.chromaStride, cx, cy, 8, 8, chromaMvX, chromaMvY);
        predictBlock(frame.cr, frame.chromaOffset(cx, cy), frame.chromaStride, reference.cr, reference.chromaOrigin, reference.chromaStride, cx, cy, 8, 8, chromaMvX, chromaMvY);
    }

    /**
     * Skipped macroblocks.
     *
     * The rules differ by picture type, and applying the P rule to a B picture is a common
     * bug that shows up as intermittent blockiness on low-motion B frames.
     *
     *  - P: zero motion vector, predict from the forward reference, reset the predictors.
     *  - B: repeat the previous macroblock's prediction mode and vectors, and do NOT reset
     *    the predictors.
     *
     * Either way the intra DC predictors reset.
     */
    _skipMacroblocks(startAddress, count, sequence, picture, frame, references, reader) {
        const isB = picture.codingType === PICTURE_TYPE_B;

        let hasForward;
        let hasBackward;
        let mvX = 0;
        let mvY = 0;

        if (isB) {
            if ((this._lastType & MB_INTRA) !== 0) {
                throw new BitstreamError(
                    'a skipped macroblock cannot follow an intra macroblock in a B picture',
                    reader ? reader.byteOffset : undefined
                );
            }
            hasForward = (this._lastType & MB_MOTION_FORWARD) !== 0;
            hasBackward = (this._lastType & MB_MOTION_BACKWARD) !== 0;
        } else {
            hasForward = true;
            hasBackward = false;
            this.motion.reset();
        }

        for (let i = 0; i < count; i++) {
            const address = startAddress + i;
            const forwardX = isB ? this.motion.get(0, 0, 0) : 0;
            const forwardY = isB ? this.motion.get(0, 0, 1) : 0;
            const backwardX = isB ? this.motion.get(0, 1, 0) : 0;
            const backwardY = isB ? this.motion.get(0, 1, 1) : 0;

            this._formPrediction(
                address, sequence, frame, references,
                hasForward, hasBackward,
                isB ? forwardX : mvX, isB ? forwardY : mvY,
                backwardX, backwardY
            );
        }

        this.blocks.resetDcPredictors(picture.intraDcPrecision);
    }

    _decodeIntraMacroblock(reader, address, sequence, picture, frame, dctType) {
        const mbX = (address % sequence.mbWidth) * 16;
        const mbY = Math.floor(address / sequence.mbWidth) * 16;

        for (let blockIndex = 0; blockIndex < BLOCK_COUNT; blockIndex++) {
            const isLuma = blockIndex < 4;
            const matrix = isLuma
                ? sequence.intraQuantiserMatrix
                : sequence.chromaIntraQuantiserMatrix;

            const coefficients = this.blocks.decodeIntra(
                reader, blockIndex, picture, matrix, this.quantiserScaleCode
            );
            idct(coefficients, this.samples, this.blocks.nonZeroCount, this.blocks.lastNonZero);

            if (isLuma) {
                this._writeIntraLuma(frame, mbX, mbY, blockIndex, dctType);
            } else {
                this._writeIntraChroma(frame, mbX >> 1, mbY >> 1, blockIndex);
            }
        }
    }

    _writeIntraLuma(frame, mbX, mbY, blockIndex, dctType) {
        const plane = frame.y;
        const stride = frame.lumaStride;
        const samples = this.samples;
        const x = mbX + LUMA_BLOCK_X[blockIndex];

        // Field DCT reorganises luma only: blocks 0 and 1 hold the even lines and 2 and 3
        // the odd ones, so rows advance by two. Chroma is never reorganised at 4:2:0.
        const step = dctType === 0 ? stride : stride * 2;
        const startY = dctType === 0 ? mbY + LUMA_BLOCK_Y[blockIndex] : mbY + (blockIndex >= 2 ? 1 : 0);

        let offset = frame.lumaOffset(x, startY);
        let s = 0;
        for (let row = 0; row < 8; row++) {
            for (let col = 0; col < 8; col++) plane[offset + col] = clampSample(samples[s + col]);
            s += 8;
            offset += step;
        }
    }

    _writeIntraChroma(frame, cx, cy, blockIndex) {
        const plane = blockIndex === 4 ? frame.cb : frame.cr;
        const stride = frame.chromaStride;
        const samples = this.samples;

        let offset = frame.chromaOffset(cx, cy);
        let s = 0;
        for (let row = 0; row < 8; row++) {
            for (let col = 0; col < 8; col++) plane[offset + col] = clampSample(samples[s + col]);
            s += 8;
            offset += stride;
        }
    }
}

function clampSample(value) {
    if (value < 0) return 0;
    if (value > 255) return 255;
    return value;
}
