// Stream index: a structural pass over the video elementary stream.
//
// Walks start codes and reads headers without decoding any pixels. Two things need this:
//
//   1. frameCount, known before playback begins. MPEG-2 stores no frame count anywhere,
//      so the only way to know it is to count coded pictures.
//   2. renderFrame(index) seeking. MPEG-2 has no per-frame random access; reaching frame N
//      means decoding from the nearest preceding entry point, and that requires knowing
//      where the entry points are.
//
// Cheap enough to run on load: it touches every byte once looking for start codes, but
// parses only headers.

import { BitReader } from './bitreader.js';
import {
    EXTENSION_START_CODE,
    EXT_PICTURE_CODING,
    EXT_QUANT_MATRIX,
    EXT_SEQUENCE,
    EXT_SEQUENCE_DISPLAY,
    GROUP_START_CODE,
    PICTURE_START_CODE,
    PICTURE_STRUCTURE_FRAME,
    PICTURE_TYPE_I,
    SEQUENCE_END_CODE,
    SEQUENCE_HEADER_CODE,
} from './constants.js';
import {
    SequenceState,
    parseQuantMatrixExtension,
    parseSequenceDisplayExtension,
    parseSequenceExtension,
    parseSequenceHeader,
    validateSequence,
} from './sequence.js';
import { GopState, PictureState, parseGopHeader, parsePictureCodingExtension, parsePictureHeader } from './picture.js';

/**
 * One coded picture. In a progressive stream this is one displayed frame; with field
 * pictures, two of these combine into one frame.
 */
class CodedPicture {
    constructor(offset, index) {
        this.offset = offset;          // byte offset of the picture start code prefix
        this.index = index;            // position in coded (bitstream) order
        this.codingType = 0;
        this.temporalReference = 0;
        this.pictureStructure = PICTURE_STRUCTURE_FRAME;
        this.isSecondField = false;    // completes a frame begun by the previous picture
        this.frameIndex = -1;          // which decoded frame this belongs to
        this.displayIndex = -1;        // position in display order
        this.entryPoint = -1;          // byte offset to start decoding from to reach it
    }
}

export class StreamIndex {
    constructor() {
        this.sequence = new SequenceState();
        this.pictures = [];      // coded order
        this.frames = [];        // decoded frames; each references 1 or 2 coded pictures
        this.gops = [];
        this.entryPoints = [];   // byte offsets of sequence headers, for seeking
        this.sequenceHeaders = [];
        this.hasSequenceEnd = false;
        this.truncated = false;
        this.warnings = [];
    }

    /** Number of displayable frames. Not the number of coded pictures when fields are used. */
    get frameCount() {
        return this.frames.length;
    }

    get pictureCount() {
        return this.pictures.length;
    }

    /**
     * Byte offset to begin decoding from in order to produce display frame `index`, plus
     * how many frames must be decoded and discarded to get there.
     */
    seekInfoFor(displayIndex) {
        const frame = this.frames[displayIndex];
        if (!frame) return null;
        return {
            offset: frame.entryPoint,
            framesToSkip: displayIndex - frame.entryPointFrameIndex,
            entryPointFrameIndex: frame.entryPointFrameIndex,
        };
    }
}

/**
 * Assign display order.
 *
 * Deliberately NOT derived from temporal_reference: that field is modulo 1024 and resets at
 * every GOP header, so using it for ordering breaks on any stream longer than a few
 * seconds. The rule is structural instead - a reference picture is held back until the next
 * reference arrives, while B pictures are emitted as soon as they are decoded.
 */
function assignDisplayOrder(frames) {
    let displayIndex = 0;
    let pendingReference = null;

    for (const frame of frames) {
        if (frame.isReference) {
            if (pendingReference) pendingReference.displayIndex = displayIndex++;
            pendingReference = frame;
        } else {
            frame.displayIndex = displayIndex++;
        }
    }
    if (pendingReference) pendingReference.displayIndex = displayIndex++;
    return displayIndex;
}

/**
 * Build an index over a video elementary stream.
 *
 * @param {Uint8Array} video elementary stream bytes
 * @param {{validate?: boolean}} [options] validate=false parses without rejecting
 *        out-of-scope streams, which is what inspection tools want.
 */
export function indexStream(video, options = {}) {
    const validate = options.validate !== false;
    const index = new StreamIndex();
    const reader = new BitReader(video);
    const picture = new PictureState();

    let currentGop = null;
    let sawSequenceExtension = false;
    let validated = false;
    let pendingPicture = null;   // parsed header, awaiting its coding extension
    let lastEntryPoint = -1;
    let expectSecondField = false;

    for (;;) {
        const codeOffset = reader.byteOffset;
        const code = reader.nextStartCode();
        if (code < 0) break;
        // Offset of the prefix itself, which is what a seek should jump to.
        const startOffset = Math.max(0, reader.byteOffset - 4);

        try {
            if (code === SEQUENCE_HEADER_CODE) {
                parseSequenceHeader(reader, index.sequence, startOffset);
                index.sequenceHeaders.push(startOffset);
                // A sequence header is a valid random access point.
                lastEntryPoint = startOffset;
            } else if (code === GROUP_START_CODE) {
                currentGop = parseGopHeader(reader, new GopState());
                currentGop.offset = startOffset;
                currentGop.firstPictureIndex = index.pictures.length;
                index.gops.push(currentGop);
                if (lastEntryPoint < 0) lastEntryPoint = startOffset;
            } else if (code === PICTURE_START_CODE) {
                parsePictureHeader(reader, picture, startOffset);
                pendingPicture = new CodedPicture(startOffset, index.pictures.length);
                pendingPicture.codingType = picture.codingType;
                pendingPicture.temporalReference = picture.temporalReference;
            } else if (code === EXTENSION_START_CODE) {
                const id = reader.read(4);
                if (id === EXT_SEQUENCE) {
                    parseSequenceExtension(reader, index.sequence, startOffset);
                    sawSequenceExtension = true;
                    if (validate && !validated) {
                        validateSequence(index.sequence, startOffset);
                        validated = true;
                    }
                } else if (id === EXT_SEQUENCE_DISPLAY) {
                    parseSequenceDisplayExtension(reader, index.sequence);
                } else if (id === EXT_QUANT_MATRIX) {
                    parseQuantMatrixExtension(reader, index.sequence);
                } else if (id === EXT_PICTURE_CODING && pendingPicture) {
                    parsePictureCodingExtension(reader, picture, startOffset);
                    pendingPicture.pictureStructure = picture.pictureStructure;

                    // Field pairing: a field picture that follows a field picture of the
                    // opposite parity completes the same frame.
                    const isField = picture.pictureStructure !== PICTURE_STRUCTURE_FRAME;
                    pendingPicture.isSecondField = isField && expectSecondField;
                    expectSecondField = isField && !expectSecondField;

                    finalisePicture(index, pendingPicture, lastEntryPoint, currentGop);
                    pendingPicture = null;
                }
                // Other extensions carry nothing this pass needs; the next start code scan
                // steps over them.
            } else if (code === SEQUENCE_END_CODE) {
                index.hasSequenceEnd = true;
            }
        } catch (err) {
            if (err.name === 'UnsupportedStreamError') throw err;
            // A malformed header should not discard the frames already indexed. Record it
            // and resync at the next start code.
            index.warnings.push({ offset: codeOffset, message: err.message });
            index.truncated = true;
            if (index.warnings.length > 64) break;
        }
    }

    // An MPEG-1 stream never produces a sequence extension. Report that clearly rather than
    // letting it look like a corrupt MPEG-2 stream.
    if (validate && !sawSequenceExtension && index.sequence.hasHeader) {
        validateSequence(index.sequence, 0);
    }

    assignDisplayOrder(index.frames);
    linkEntryPoints(index);
    return index;
}

/** Attach a coded picture to the index, starting or completing a frame. */
function finalisePicture(index, coded, entryPoint, gop) {
    index.pictures.push(coded);

    if (coded.isSecondField && index.frames.length > 0) {
        const frame = index.frames[index.frames.length - 1];
        frame.pictures.push(coded);
        coded.frameIndex = frame.frameIndex;
        return;
    }

    const frame = {
        frameIndex: index.frames.length,
        pictures: [coded],
        codingType: coded.codingType,
        isReference: coded.codingType === PICTURE_TYPE_I || coded.codingType === 2,
        offset: coded.offset,
        entryPoint: entryPoint >= 0 ? entryPoint : coded.offset,
        entryPointFrameIndex: 0,
        displayIndex: -1,
        gopOffset: gop ? gop.offset : -1,
    };
    coded.frameIndex = frame.frameIndex;
    index.frames.push(frame);

    if (coded.codingType === PICTURE_TYPE_I) {
        index.entryPoints.push({
            offset: frame.entryPoint,
            frameIndex: frame.frameIndex,
        });
    }
}

/**
 * For every frame, record which entry point precedes it, so a seek knows how many frames
 * it has to decode and throw away.
 */
function linkEntryPoints(index) {
    let current = null;
    for (const frame of index.frames) {
        if (current === null || frame.entryPoint !== current.offset) {
            const match = index.entryPoints.find((e) => e.offset === frame.entryPoint);
            if (match) current = match;
        }
        frame.entryPointFrameIndex = current ? current.frameIndex : 0;
    }
}
