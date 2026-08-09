// Slice and macroblock layer.
//
// A slice is an independently decodable run of macroblocks within one macroblock row.
// Predictors reset at every slice start, which is what makes error recovery possible.

import { BitstreamError } from './errors.js';
import {
    PICTURE_STRUCTURE_BOTTOM_FIELD,
    PICTURE_TYPE_B,
    PICTURE_TYPE_I,
    PICTURE_TYPE_P,
    SLICE_START_CODE_MAX,
} from './constants.js';
import { pictureMbHeight } from './picture.js';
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
    E_BOTTOM_FROM_TOP,
    E_TOP_FROM_BOTTOM,
    MV_FORMAT_FIELD,
    MV_FORMAT_FRAME,
    MotionState,
    chromaVector420,
    decodeDmvector,
    decodeMotionVectorComponent,
    dualPrimeComponent,
} from './motion.js';
import { addResidual, addResidualField, averageBlocks, predictBlock } from './mc.js';
import { CHROMA_BORDER, LUMA_BORDER } from './frame.js';

/** Blocks per macroblock at 4:2:0. */
const BLOCK_COUNT = 6;

/** Position of each luma block within the 16x16 macroblock. */
const LUMA_BLOCK_X = [0, 8, 0, 8];
const LUMA_BLOCK_Y = [0, 0, 8, 8];

/** frame_motion_type codes (Table 6-17), used only in frame pictures. */
const FRAME_MOTION_FIELD = 1;
const FRAME_MOTION_FRAME = 2;

/** field_motion_type codes (Table 6-18), used only in field pictures. */
const FIELD_MOTION_FIELD = 1;
const FIELD_MOTION_16X8 = 2;

/**
 * Dual prime, which is code 3 in both Table 6-17 and Table 6-18. The shared value is
 * convenient rather than coincidental: the two tables are deliberately aligned there.
 */
const MOTION_DUAL_PRIME = 3;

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

/**
 * Where a picture's samples land in the frame buffer.
 *
 * A frame picture writes consecutive rows. A field picture writes every other row, starting
 * at the row matching its parity, so the stride doubles and the origin shifts down by one
 * row for a bottom field.
 *
 * Expressing that as an origin plus a stride is what keeps every write path in this file
 * identical for both kinds of picture: below this point nothing needs to know which it is
 * decoding, and all picture coordinates are simply coordinates within the picture.
 */
class Destination {
    constructor() {
        this.lumaOrigin = 0;
        this.lumaStride = 0;
        this.chromaOrigin = 0;
        this.chromaStride = 0;
    }

    set(frame, picture) {
        if (picture.isFramePicture) {
            this.lumaOrigin = frame.lumaOrigin;
            this.lumaStride = frame.lumaStride;
            this.chromaOrigin = frame.chromaOrigin;
            this.chromaStride = frame.chromaStride;
            return;
        }

        const parity = picture.pictureStructure === PICTURE_STRUCTURE_BOTTOM_FIELD ? 1 : 0;
        this.lumaOrigin = frame.lumaOrigin + parity * frame.lumaStride;
        this.lumaStride = frame.lumaStride * 2;
        this.chromaOrigin = frame.chromaOrigin + parity * frame.chromaStride;
        this.chromaStride = frame.chromaStride * 2;
    }

    luma(x, y) {
        return this.lumaOrigin + y * this.lumaStride + x;
    }

    chroma(x, y) {
        return this.chromaOrigin + y * this.chromaStride + x;
    }
}

/**
 * Resolve which decoded frame holds the reference field of the requested parity, for a
 * prediction in a field picture.
 *
 * The ordinary answer is the forward or backward reference frame, with the parity bit
 * choosing one of its two fields.
 *
 * The exception is the second field of a P frame. By then the most recently decoded
 * reference field of the opposite parity is the FIRST FIELD OF THE FRAME BEING DECODED
 * (7.6.2.1, Figures 7-7 and 7-8), which sits in neither reference slot because the frame is
 * still being built. Missing this reads a field one whole frame too old: the picture stays
 * recognisable and only alternate lines lag, so it reads as judder or combing rather than as
 * obvious corruption.
 *
 * B pictures never hit the exception. A B field is not a reference, so neither is its
 * partner field, and both directions always resolve to a completed reference frame.
 */
function referenceFieldSource(references, picture, direction, refParity) {
    if (direction === 1) return references.backward;
    if (
        picture.codingType !== PICTURE_TYPE_B &&
        references.isSecondField &&
        refParity !== references.currentParity
    ) {
        return references.current;
    }
    return references.forward;
}

export class SliceDecoder {
    constructor() {
        this.blocks = new BlockDecoder();
        this.motion = new MotionState();
        /** IDCT output for one block. */
        this.samples = new Int16Array(64);
        /** Sample geometry of the picture being decoded. */
        this.dest = new Destination();

        // Scratch for the second direction of a bidirectional prediction. Preallocated so
        // the macroblock path allocates nothing.
        this.lumaTemp = new Uint8Array(16 * 16);
        this.chromaTemp = new Uint8Array(8 * 8 * 2);

        // Field picture motion, indexed r * 2 + s: up to two vectors per direction.
        this._fieldSelect = new Uint8Array(4);
        this._fieldMvX = new Int32Array(4);
        this._fieldMvY = new Int32Array(4);

        this.quantiserScaleCode = 1;
        this.macroblocksDecoded = 0;
        this.skippedMacroblocks = 0;

        // Coverage counters for the interlaced coding tools. These turn "does the corpus
        // actually exercise this path?" into something a test can assert, rather than
        // something inferred from a green board. Without them the likely outcome is a
        // passing suite over a dual prime branch nothing ever executed.
        this.fieldPictureMacroblocks = 0;
        this.sixteenByEightMacroblocks = 0;
        this.dualPrimeMacroblocks = 0;
        /** Dual prime inside a frame picture, which no fixture in the corpus contains. */
        this.dualPrimeFrameMacroblocks = 0;

        // Retained across macroblocks so a skipped B macroblock can repeat them.
        this._lastType = 0;
    }

    /**
     * @param {BitReader} reader positioned just past the slice start code
     * @param {number} sliceStartCode carries the macroblock row
     * @param {object} sequence SequenceState
     * @param {object} picture PictureState
     * @param {Frame} frame target
     * @param {{forward: Frame|null, backward: Frame|null, current: Frame|null,
     *          currentParity: number, isSecondField: boolean}} references
     */
    decodeSlice(reader, sliceStartCode, sequence, picture, frame, references) {
        if (sliceStartCode < 1 || sliceStartCode > SLICE_START_CODE_MAX) {
            throw new BitstreamError(`invalid slice start code ${sliceStartCode}`, reader.byteOffset);
        }

        // A field picture covers half the frame's macroblock rows. Bounding against the
        // frame height instead would accept a slice row that writes past the end of the
        // field, and would not catch a desynchronised picture at all.
        const mbHeight = pictureMbHeight(sequence, picture);

        // The row comes from the start code rather than a running counter. Trusting it lets
        // a decoder recover from a lost slice instead of shifting every later macroblock.
        const mbRow = sliceStartCode - 1;
        if (mbRow >= mbHeight) {
            throw new BitstreamError(
                `slice row ${mbRow} beyond picture height ${mbHeight}`,
                reader.byteOffset
            );
        }

        this.dest.set(frame, picture);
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

            if (address >= mbWidth * mbHeight) {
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
        const isFieldPicture = !picture.isFramePicture;
        const hasMotion = hasForward || hasBackward;

        // The motion type field is present only when the macroblock actually has motion, and
        // in a frame picture only when frame_pred_frame_dct is clear. When it is absent the
        // default is whatever the picture's natural prediction is: frame-based in a frame
        // picture, field-based in a field picture (notes (a) to Tables 7-9 and 7-10).
        // Reading it unconditionally desynchronises the whole picture.
        let motionType = isFieldPicture ? FIELD_MOTION_FIELD : FRAME_MOTION_FRAME;
        if (isFieldPicture) {
            if (hasMotion) motionType = reader.read(2);
        } else if (!picture.framePredFrameDct && hasMotion) {
            motionType = reader.read(2);
        }
        if (motionType === 0) {
            throw new BitstreamError(
                `${isFieldPicture ? 'field' : 'frame'}_motion_type 0 is reserved`,
                reader.byteOffset
            );
        }

        // dct_type exists only in frame pictures. A field picture's blocks are already field
        // organised, so there is nothing to choose.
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
                // macroblock. The assumed default therefore decides the vector's format,
                // and in a FIELD picture that default is field-based, which means
                // motion_vectors() emits a motion_vertical_field_select bit ahead of the
                // vector. Skipping that single bit desynchronises every following
                // macroblock, and only on interlaced streams that also use concealment.
                if (isFieldPicture) reader.read1(); // motion_vertical_field_select[0][0]

                const format = isFieldPicture ? MV_FORMAT_FIELD : MV_FORMAT_FRAME;
                const structure = picture.pictureStructure;
                decodeMotionVectorComponent(
                    reader, this.motion, 0, 0, 0, picture.fCode[0][0], format, structure
                );
                decodeMotionVectorComponent(
                    reader, this.motion, 0, 0, 1, picture.fCode[0][1], format, structure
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

        if (motionType === MOTION_DUAL_PRIME) {
            this._decodeDualPrimeMacroblock(
                reader, address, sequence, picture, frame, references, hasPattern, dctType
            );
            return;
        }

        if (isFieldPicture) {
            this._decodeFieldPictureMacroblock(
                reader, address, sequence, picture, frame, references,
                motionType, hasForward, hasBackward, hasPattern
            );
            return;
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
        this._addResidualBlocks(reader, sequence, picture, frame, cbp, mbX, mbY, dctType);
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

    /**
     * Motion compensation in a field picture: field-based (one vector for the whole
     * macroblock) or 16x8 (one vector for the upper eight field lines, one for the lower).
     *
     * Everything here is in field coordinates. The macroblock is 16 samples by 16 FIELD
     * lines, so it spans 32 frame lines, and the vertical motion vectors are in field lines
     * too. The Destination set up in decodeSlice already carries the row interleave, so the
     * geometry below reads exactly like the frame-picture case.
     */
    _decodeFieldPictureMacroblock(
        reader, address, sequence, picture, frame, references,
        motionType, hasForward, hasBackward, hasPattern
    ) {
        const motion = this.motion;
        const structure = picture.pictureStructure;
        const isPPicture = picture.codingType === PICTURE_TYPE_P;

        const select = this._fieldSelect;
        const mvX = this._fieldMvX;
        const mvY = this._fieldMvY;

        // 16x8 codes two vectors per direction and field-based codes one (Table 6-18).
        const vectorCount = motionType === FIELD_MOTION_16X8 ? 2 : 1;

        this.fieldPictureMacroblocks++;
        if (vectorCount === 2) this.sixteenByEightMacroblocks++;

        if (hasForward) {
            for (let r = 0; r < vectorCount; r++) {
                select[r * 2] = reader.read1();
                mvX[r * 2] = decodeMotionVectorComponent(
                    reader, motion, r, 0, 0, picture.fCode[0][0], MV_FORMAT_FIELD, structure
                );
                mvY[r * 2] = decodeMotionVectorComponent(
                    reader, motion, r, 0, 1, picture.fCode[0][1], MV_FORMAT_FIELD, structure
                );
            }
            // One coded vector has to seed both predictors; two update their own (Table
            // 7-10, where 16x8 updates "None").
            if (vectorCount === 1) motion.duplicateToSecond(0);
        } else if (isPPicture) {
            // No vectors coded for a non-intra P macroblock. 7.6.3.5 makes this field-based
            // with a zero vector, predicting from the field of the SAME PARITY as the field
            // being decoded, with the predictors reset.
            motion.reset();
            select[0] = references.currentParity;
            mvX[0] = 0;
            mvY[0] = 0;
        }

        if (hasBackward) {
            for (let r = 0; r < vectorCount; r++) {
                select[r * 2 + 1] = reader.read1();
                mvX[r * 2 + 1] = decodeMotionVectorComponent(
                    reader, motion, r, 1, 0, picture.fCode[1][0], MV_FORMAT_FIELD, structure
                );
                mvY[r * 2 + 1] = decodeMotionVectorComponent(
                    reader, motion, r, 1, 1, picture.fCode[1][1], MV_FORMAT_FIELD, structure
                );
            }
            if (vectorCount === 1) motion.duplicateToSecond(1);
        }

        let cbp = 0;
        if (hasPattern) {
            cbp = VLC_CODED_BLOCK_PATTERN.decodeOrThrow(reader, 'coded_block_pattern');
        }

        const predictForward = hasForward || isPPicture;
        const useBoth = predictForward && hasBackward;
        const mbX = (address % sequence.mbWidth) * 16;
        const mbY = Math.floor(address / sequence.mbWidth) * 16;

        // Field-based covers all 16 field lines in one region; 16x8 covers 8 lines each.
        const regionHeight = vectorCount === 2 ? 8 : 16;

        for (let r = 0; r < vectorCount; r++) {
            const regionY = r * 8;
            if (predictForward) {
                const parity = select[r * 2];
                this._predictFieldPicture(
                    frame, referenceFieldSource(references, picture, 0, parity), parity,
                    mbX, mbY, regionY, regionHeight, mvX[r * 2], mvY[r * 2], false
                );
            }
            if (hasBackward) {
                const parity = select[r * 2 + 1];
                this._predictFieldPicture(
                    frame, referenceFieldSource(references, picture, 1, parity), parity,
                    mbX, mbY, regionY, regionHeight, mvX[r * 2 + 1], mvY[r * 2 + 1], useBoth
                );
            }
            if (useBoth) {
                this._averageFieldPicture(frame, mbX, mbY, regionY, regionHeight);
            }
        }

        this.blocks.resetDcPredictors(picture.intraDcPrecision);
        if (!hasPattern) return;

        // dct_type is absent in a field picture, so the blocks are always written as eight
        // consecutive field lines.
        this._addResidualBlocks(reader, sequence, picture, frame, cbp, mbX, mbY, 0);
    }

    /**
     * Dual prime prediction (7.6.3.6, 7.6.5, 7.6.7.4).
     *
     * One field vector is coded. From it a second is derived for the opposite parity field,
     * scaled for the different temporal distance and nudged by a differential vector of at
     * most one half sample per component. Both predictions are formed and averaged.
     *
     * The point of it is cheap bidirectional-quality prediction in a stream with no B
     * pictures, which is why it turns up in low delay and broadcast contribution encodes.
     *
     * A frame picture does this twice, once per field, giving four predictions; a field
     * picture does it once. The scaling factor m differs between the two because a frame
     * picture's fields sit at different distances from the reference frame, while in a field
     * picture the same-parity reference is always two field periods away and the
     * opposite-parity one always a single field period away, so m is 1.
     */
    _decodeDualPrimeMacroblock(
        reader, address, sequence, picture, frame, references, hasPattern, dctType
    ) {
        if (picture.codingType !== PICTURE_TYPE_P) {
            // 7.6.1: dual prime is defined only where there are no B pictures between the
            // predicted and reference fields, which confines it to P pictures.
            throw new BitstreamError(
                'dual-prime prediction is only valid in P pictures',
                reader.byteOffset
            );
        }
        this.dualPrimeMacroblocks++;

        const motion = this.motion;
        const structure = picture.pictureStructure;

        // dmvector is INTERLEAVED between the two vector components, not appended after
        // them. Reading both components and then both differentials consumes the same number
        // of bits and desynchronises nothing immediately, so the mistake survives until the
        // vectors themselves are wrong.
        const mvX = decodeMotionVectorComponent(
            reader, motion, 0, 0, 0, picture.fCode[0][0], MV_FORMAT_FIELD, structure
        );
        const dmvX = decodeDmvector(reader);
        const mvY = decodeMotionVectorComponent(
            reader, motion, 0, 0, 1, picture.fCode[0][1], MV_FORMAT_FIELD, structure
        );
        const dmvY = decodeDmvector(reader);

        // One coded vector, so both predictors track it (Tables 7-9 and 7-10).
        motion.duplicateToSecond(0);

        let cbp = 0;
        if (hasPattern) {
            cbp = VLC_CODED_BLOCK_PATTERN.decodeOrThrow(reader, 'coded_block_pattern');
        }

        const mbX = (address % sequence.mbWidth) * 16;
        const mbY = Math.floor(address / sequence.mbWidth) * 16;

        if (picture.isFramePicture) {
            this.dualPrimeFrameMacroblocks++;

            // Field distances from the reference frame depend on which field is displayed
            // first: with top_field_first the current top field is one field period from the
            // reference bottom field and the current bottom field is three from the
            // reference top field, and the roles swap when the bottom field leads.
            const mTopFromBottom = picture.topFieldFirst ? 1 : 3;
            const mBottomFromTop = picture.topFieldFirst ? 3 : 1;

            const oppositeX = [
                dualPrimeComponent(mvX, mTopFromBottom, 0, dmvX),
                dualPrimeComponent(mvX, mBottomFromTop, 0, dmvX),
            ];
            const oppositeY = [
                dualPrimeComponent(mvY, mTopFromBottom, E_TOP_FROM_BOTTOM, dmvY),
                dualPrimeComponent(mvY, mBottomFromTop, E_BOTTOM_FROM_TOP, dmvY),
            ];

            const forward = references.forward;
            for (let field = 0; field < 2; field++) {
                // Same parity uses the coded vector, opposite parity the derived one.
                this._predictField(frame, forward, mbX, mbY, field, field, mvX, mvY, false);
                this._predictField(
                    frame, forward, mbX, mbY, field, 1 - field,
                    oppositeX[field], oppositeY[field], true
                );
                this._averageField(frame, mbX, mbY, field);
            }
        } else {
            const parity = references.currentParity;
            const opposite = 1 - parity;
            const e = parity === 1 ? E_BOTTOM_FROM_TOP : E_TOP_FROM_BOTTOM;

            this._predictFieldPicture(
                frame, referenceFieldSource(references, picture, 0, parity), parity,
                mbX, mbY, 0, 16, mvX, mvY, false
            );
            this._predictFieldPicture(
                frame, referenceFieldSource(references, picture, 0, opposite), opposite,
                mbX, mbY, 0, 16,
                dualPrimeComponent(mvX, 1, 0, dmvX),
                dualPrimeComponent(mvY, 1, e, dmvY),
                true
            );
            this._averageFieldPicture(frame, mbX, mbY, 0, 16);
        }

        this.blocks.resetDcPredictors(picture.intraDcPrecision);
        if (!hasPattern) return;

        this._addResidualBlocks(
            reader, sequence, picture, frame, cbp, mbX, mbY,
            picture.isFramePicture ? dctType : 0
        );
    }

    /**
     * Predict one region of a field-picture macroblock from one field of a reference frame.
     *
     * @param {number} regionY field line offset within the macroblock: 0, or 8 for the
     *        lower half of a 16x8 prediction
     * @param {number} height field lines to predict, 16 or 8
     * @param {boolean} toTemp write into scratch instead of the frame, for averaging
     */
    _predictFieldPicture(frame, reference, refParity, mbX, mbY, regionY, height, mvX, mvY, toTemp) {
        if (!reference) {
            throw new BitstreamError('field prediction with no reference frame');
        }

        const dest = this.dest;

        // One field of the reference: every other row, starting at the parity's row.
        const refLumaOrigin = reference.lumaOrigin + refParity * reference.lumaStride;
        const refLumaStride = reference.lumaStride * 2;
        const refChromaOrigin = reference.chromaOrigin + refParity * reference.chromaStride;
        const refChromaStride = reference.chromaStride * 2;

        const y = mbY + regionY;
        const cx = mbX >> 1;
        const cy = y >> 1;
        const chromaHeight = height >> 1;

        const chromaMvX = chromaVector420(mvX);
        const chromaMvY = chromaVector420(mvY);

        // Scratch layout mirrors the region layout so the two halves of a 16x8 prediction
        // never overlap: luma rows regionY..regionY+height, chroma rows half of that.
        const lumaTempOffset = regionY * 16;
        const chromaTempOffset = (regionY >> 1) * 8;

        const lumaWidth = reference.codedWidth;
        const chromaWidth = reference.codedWidth >> 1;

        if (toTemp) {
            predictBlock(this.lumaTemp, lumaTempOffset, 16, reference.y, refLumaOrigin, refLumaStride, lumaWidth, LUMA_BORDER, mbX, y, 16, height, mvX, mvY);
            predictBlock(this.chromaTemp, chromaTempOffset, 8, reference.cb, refChromaOrigin, refChromaStride, chromaWidth, CHROMA_BORDER, cx, cy, 8, chromaHeight, chromaMvX, chromaMvY);
            predictBlock(this.chromaTemp, 64 + chromaTempOffset, 8, reference.cr, refChromaOrigin, refChromaStride, chromaWidth, CHROMA_BORDER, cx, cy, 8, chromaHeight, chromaMvX, chromaMvY);
            return;
        }

        predictBlock(frame.y, dest.luma(mbX, y), dest.lumaStride, reference.y, refLumaOrigin, refLumaStride, lumaWidth, LUMA_BORDER, mbX, y, 16, height, mvX, mvY);
        predictBlock(frame.cb, dest.chroma(cx, cy), dest.chromaStride, reference.cb, refChromaOrigin, refChromaStride, chromaWidth, CHROMA_BORDER, cx, cy, 8, chromaHeight, chromaMvX, chromaMvY);
        predictBlock(frame.cr, dest.chroma(cx, cy), dest.chromaStride, reference.cr, refChromaOrigin, refChromaStride, chromaWidth, CHROMA_BORDER, cx, cy, 8, chromaHeight, chromaMvX, chromaMvY);
    }

    _averageFieldPicture(frame, mbX, mbY, regionY, height) {
        const dest = this.dest;
        const y = mbY + regionY;
        const cx = mbX >> 1;
        const cy = y >> 1;
        const lumaTempOffset = regionY * 16;
        const chromaTempOffset = (regionY >> 1) * 8;

        averageBlocks(frame.y, dest.luma(mbX, y), dest.lumaStride, this.lumaTemp, lumaTempOffset, 16, 16, height);
        averageBlocks(frame.cb, dest.chroma(cx, cy), dest.chromaStride, this.chromaTemp, chromaTempOffset, 8, 8, height >> 1);
        averageBlocks(frame.cr, dest.chroma(cx, cy), dest.chromaStride, this.chromaTemp, 64 + chromaTempOffset, 8, 8, height >> 1);
    }

    /** Predict one field of a macroblock in a FRAME picture, from a reference field. */
    _predictField(frame, reference, mbX, mbY, destField, refParity, mvX, mvY, toTemp) {
        if (!reference) throw new BitstreamError('field prediction with no reference frame');

        const dest = this.dest;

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

        const lumaWidth = reference.codedWidth;
        const chromaWidth = reference.codedWidth >> 1;

        if (toTemp) {
            predictBlock(this.lumaTemp, destField * 8 * 16, 16, reference.y, refLumaOrigin, reference.lumaStride * 2, lumaWidth, LUMA_BORDER, mbX, fieldY, 16, 8, mvX, mvY);
            predictBlock(this.chromaTemp, destField * 4 * 8, 8, reference.cb, refChromaOrigin, reference.chromaStride * 2, chromaWidth, CHROMA_BORDER, cx, chromaFieldY, 8, 4, chromaMvX, chromaMvY);
            predictBlock(this.chromaTemp, 64 + destField * 4 * 8, 8, reference.cr, refChromaOrigin, reference.chromaStride * 2, chromaWidth, CHROMA_BORDER, cx, chromaFieldY, 8, 4, chromaMvX, chromaMvY);
            return;
        }

        predictBlock(frame.y, dest.luma(mbX, mbY + destField), dest.lumaStride * 2, reference.y, refLumaOrigin, reference.lumaStride * 2, lumaWidth, LUMA_BORDER, mbX, fieldY, 16, 8, mvX, mvY);
        predictBlock(frame.cb, dest.chroma(cx, (mbY >> 1) + destField), dest.chromaStride * 2, reference.cb, refChromaOrigin, reference.chromaStride * 2, chromaWidth, CHROMA_BORDER, cx, chromaFieldY, 8, 4, chromaMvX, chromaMvY);
        predictBlock(frame.cr, dest.chroma(cx, (mbY >> 1) + destField), dest.chromaStride * 2, reference.cr, refChromaOrigin, reference.chromaStride * 2, chromaWidth, CHROMA_BORDER, cx, chromaFieldY, 8, 4, chromaMvX, chromaMvY);
    }

    _averageField(frame, mbX, mbY, destField) {
        const dest = this.dest;
        const cx = mbX >> 1;
        averageBlocks(frame.y, dest.luma(mbX, mbY + destField), dest.lumaStride * 2, this.lumaTemp, destField * 8 * 16, 16, 16, 8);
        averageBlocks(frame.cb, dest.chroma(cx, (mbY >> 1) + destField), dest.chromaStride * 2, this.chromaTemp, destField * 4 * 8, 8, 8, 4);
        averageBlocks(frame.cr, dest.chroma(cx, (mbY >> 1) + destField), dest.chromaStride * 2, this.chromaTemp, 64 + destField * 4 * 8, 8, 8, 4);
    }

    /** Decode the coded blocks of a predicted macroblock and add them to the prediction. */
    _addResidualBlocks(reader, sequence, picture, frame, cbp, mbX, mbY, dctType) {
        const dest = this.dest;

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
                    addResidual(frame.y, dest.luma(x, y), dest.lumaStride, this.samples);
                } else {
                    const fieldOffset = blockIndex >= 2 ? 1 : 0;
                    addResidualField(
                        frame.y,
                        dest.luma(x, mbY + fieldOffset),
                        dest.lumaStride,
                        this.samples
                    );
                }
            } else {
                const plane = blockIndex === 4 ? frame.cb : frame.cr;
                addResidual(
                    plane,
                    dest.chroma(mbX >> 1, mbY >> 1),
                    dest.chromaStride,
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
        const dest = this.dest;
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
            averageBlocks(frame.y, dest.luma(mbX, mbY), dest.lumaStride, this.lumaTemp, 0, 16, 16, 16);
            averageBlocks(frame.cb, dest.chroma(cx, cy), dest.chromaStride, this.chromaTemp, 0, 8, 8, 8);
            averageBlocks(frame.cr, dest.chroma(cx, cy), dest.chromaStride, this.chromaTemp, 64, 8, 8, 8);
        }
    }

    /** @param {boolean} toTemp write into scratch instead of the frame, for averaging */
    _predictInto(frame, reference, mbX, mbY, cx, cy, mvX, mvY, toTemp) {
        const dest = this.dest;
        const chromaMvX = chromaVector420(mvX);
        const chromaMvY = chromaVector420(mvY);

        const lumaWidth = reference.codedWidth;
        const chromaWidth = reference.codedWidth >> 1;

        if (toTemp) {
            predictBlock(this.lumaTemp, 0, 16, reference.y, reference.lumaOrigin, reference.lumaStride, lumaWidth, LUMA_BORDER, mbX, mbY, 16, 16, mvX, mvY);
            predictBlock(this.chromaTemp, 0, 8, reference.cb, reference.chromaOrigin, reference.chromaStride, chromaWidth, CHROMA_BORDER, cx, cy, 8, 8, chromaMvX, chromaMvY);
            predictBlock(this.chromaTemp, 64, 8, reference.cr, reference.chromaOrigin, reference.chromaStride, chromaWidth, CHROMA_BORDER, cx, cy, 8, 8, chromaMvX, chromaMvY);
            return;
        }

        predictBlock(frame.y, dest.luma(mbX, mbY), dest.lumaStride, reference.y, reference.lumaOrigin, reference.lumaStride, lumaWidth, LUMA_BORDER, mbX, mbY, 16, 16, mvX, mvY);
        predictBlock(frame.cb, dest.chroma(cx, cy), dest.chromaStride, reference.cb, reference.chromaOrigin, reference.chromaStride, chromaWidth, CHROMA_BORDER, cx, cy, 8, 8, chromaMvX, chromaMvY);
        predictBlock(frame.cr, dest.chroma(cx, cy), dest.chromaStride, reference.cr, reference.chromaOrigin, reference.chromaStride, chromaWidth, CHROMA_BORDER, cx, cy, 8, 8, chromaMvX, chromaMvY);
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
        if (!picture.isFramePicture) {
            this._skipFieldPictureMacroblocks(
                startAddress, count, sequence, picture, frame, references, reader
            );
            return;
        }

        const isB = picture.codingType === PICTURE_TYPE_B;

        let hasForward;
        let hasBackward;
        const mvX = 0;
        const mvY = 0;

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

    /**
     * Skipped macroblocks in a field picture (7.6.6.1 and 7.6.6.3).
     *
     * Both picture types predict field-based from the field of the SAME PARITY as the field
     * being decoded. The field select bit is not inherited from the previous macroblock even
     * in a B picture, where everything else about the prediction is.
     *
     *  - P: zero vector, predictors reset.
     *  - B: direction copied from the previous macroblock, vectors taken from the
     *    predictors, predictors left alone.
     */
    _skipFieldPictureMacroblocks(startAddress, count, sequence, picture, frame, references, reader) {
        const isB = picture.codingType === PICTURE_TYPE_B;
        const parity = references.currentParity;

        let hasForward;
        let hasBackward;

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

        const forwardX = isB ? this.motion.get(0, 0, 0) : 0;
        const forwardY = isB ? this.motion.get(0, 0, 1) : 0;
        const backwardX = isB ? this.motion.get(0, 1, 0) : 0;
        const backwardY = isB ? this.motion.get(0, 1, 1) : 0;
        const useBoth = hasForward && hasBackward;

        for (let i = 0; i < count; i++) {
            const address = startAddress + i;
            const mbX = (address % sequence.mbWidth) * 16;
            const mbY = Math.floor(address / sequence.mbWidth) * 16;

            if (hasForward) {
                this._predictFieldPicture(
                    frame, referenceFieldSource(references, picture, 0, parity), parity,
                    mbX, mbY, 0, 16, forwardX, forwardY, false
                );
            }
            if (hasBackward) {
                this._predictFieldPicture(
                    frame, referenceFieldSource(references, picture, 1, parity), parity,
                    mbX, mbY, 0, 16, backwardX, backwardY, useBoth
                );
            }
            if (useBoth) {
                this._averageFieldPicture(frame, mbX, mbY, 0, 16);
            }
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
        const dest = this.dest;
        const plane = frame.y;
        const stride = dest.lumaStride;
        const samples = this.samples;
        const x = mbX + LUMA_BLOCK_X[blockIndex];

        // Field DCT reorganises luma only: blocks 0 and 1 hold the even lines and 2 and 3
        // the odd ones, so rows advance by two. Chroma is never reorganised at 4:2:0.
        // dct_type is always zero in a field picture, whose rows are already field lines.
        const step = dctType === 0 ? stride : stride * 2;
        const startY = dctType === 0 ? mbY + LUMA_BLOCK_Y[blockIndex] : mbY + (blockIndex >= 2 ? 1 : 0);

        let offset = dest.luma(x, startY);
        let s = 0;
        for (let row = 0; row < 8; row++) {
            for (let col = 0; col < 8; col++) plane[offset + col] = clampSample(samples[s + col]);
            s += 8;
            offset += step;
        }
    }

    _writeIntraChroma(frame, cx, cy, blockIndex) {
        const dest = this.dest;
        const plane = blockIndex === 4 ? frame.cb : frame.cr;
        const stride = dest.chromaStride;
        const samples = this.samples;

        let offset = dest.chroma(cx, cy);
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
