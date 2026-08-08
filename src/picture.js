// Picture layer: group_of_pictures_header, picture_header and picture_coding_extension.
//
// PictureState is reset per picture. Nothing here decodes pixels; it establishes the
// parameters every later stage depends on.

import { BitstreamError } from './errors.js';
import {
    PICTURE_STRUCTURE_FRAME,
    PICTURE_STRUCTURE_NAME,
    PICTURE_TYPE_B,
    PICTURE_TYPE_D,
    PICTURE_TYPE_I,
    PICTURE_TYPE_NAME,
    PICTURE_TYPE_P,
} from './constants.js';

/** f_code value meaning "no motion vectors in this direction". Not a real range. */
export const F_CODE_UNUSED = 15;

export class PictureState {
    constructor() {
        this.reset();
    }

    reset() {
        this.temporalReference = 0;
        this.codingType = 0;
        this.vbvDelay = 0;

        // f_code[direction][component]: direction 0 = forward, 1 = backward;
        // component 0 = horizontal, 1 = vertical.
        //
        // The index order matters and is easy to transpose. In progressive content the four
        // values are often equal, which hides a transposition completely; interlaced content
        // typically uses a smaller vertical code and exposes it immediately.
        this.fCode = [
            [F_CODE_UNUSED, F_CODE_UNUSED],
            [F_CODE_UNUSED, F_CODE_UNUSED],
        ];

        this.intraDcPrecision = 0;
        this.pictureStructure = PICTURE_STRUCTURE_FRAME;
        this.topFieldFirst = false;
        this.framePredFrameDct = false;
        this.concealmentMotionVectors = false;
        this.qScaleType = false;
        this.intraVlcFormat = false;
        this.alternateScan = false;
        this.repeatFirstField = false;
        this.chroma420Type = false;
        this.progressiveFrame = false;
        this.compositeDisplayFlag = false;

        this.hasCodingExtension = false;
    }

    get typeName() {
        return PICTURE_TYPE_NAME[this.codingType] || `unknown(${this.codingType})`;
    }

    get structureName() {
        return PICTURE_STRUCTURE_NAME[this.pictureStructure] || `unknown(${this.pictureStructure})`;
    }

    get isFramePicture() {
        return this.pictureStructure === PICTURE_STRUCTURE_FRAME;
    }

    /** True when this picture is used as a reference by later pictures. */
    get isReference() {
        return this.codingType === PICTURE_TYPE_I || this.codingType === PICTURE_TYPE_P;
    }
}

export class GopState {
    constructor() {
        this.hours = 0;
        this.minutes = 0;
        this.seconds = 0;
        this.frames = 0;
        this.dropFrame = false;
        this.closedGop = false;
        this.brokenLink = false;
    }
}

/** Parse group_of_pictures_header(), start code already consumed. */
export function parseGopHeader(reader, gop = new GopState()) {
    // time_code is 25 bits: drop frame flag, hours, minutes, a marker, seconds, frames.
    gop.dropFrame = reader.readFlag();
    gop.hours = reader.read(5);
    gop.minutes = reader.read(6);
    reader.readMarkerBit('group_of_pictures_header time_code');
    gop.seconds = reader.read(6);
    gop.frames = reader.read(6);

    // closed_gop=0 at a random access point means the leading B pictures reference a frame
    // that was never decoded; broken_link=1 means the same after an edit. Both are recorded
    // so the frame store can drop those B pictures instead of predicting from nothing.
    gop.closedGop = reader.readFlag();
    gop.brokenLink = reader.readFlag();
    return gop;
}

/** Parse picture_header(), start code already consumed. */
export function parsePictureHeader(reader, picture, offset) {
    picture.reset();
    picture.temporalReference = reader.read(10);
    picture.codingType = reader.read(3);
    picture.vbvDelay = reader.read(16);

    if (picture.codingType === PICTURE_TYPE_D) {
        throw new BitstreamError('D pictures are MPEG-1 only and not valid in MPEG-2', offset);
    }
    if (picture.codingType < PICTURE_TYPE_I || picture.codingType > PICTURE_TYPE_D) {
        throw new BitstreamError(`invalid picture_coding_type ${picture.codingType}`, offset);
    }

    // These are MPEG-1 legacy fields. They must be READ so the bit position stays correct,
    // and then IGNORED: in MPEG-2 the real f_codes come from picture_coding_extension, and
    // a conformant encoder writes 7 here. Using these values decodes every motion vector
    // wrong while still looking like a plausible decoder.
    if (picture.codingType === PICTURE_TYPE_P || picture.codingType === PICTURE_TYPE_B) {
        reader.read(1); // full_pel_forward_vector - MPEG-1 only, always 0 in MPEG-2
        reader.read(3); // forward_f_code - superseded by picture_coding_extension
    }
    if (picture.codingType === PICTURE_TYPE_B) {
        reader.read(1); // full_pel_backward_vector
        reader.read(3); // backward_f_code
    }

    // extra_information_picture: a 1 bit introduces another byte, terminated by a 0 bit.
    let guard = 0;
    while (reader.read(1) === 1) {
        reader.read(8);
        if (++guard > 4096) {
            throw new BitstreamError('runaway extra_information_picture; lost sync', offset);
        }
    }

    return picture;
}

/** Parse picture_coding_extension(), extension identifier already consumed. */
export function parsePictureCodingExtension(reader, picture, offset) {
    picture.fCode[0][0] = reader.read(4);
    picture.fCode[0][1] = reader.read(4);
    picture.fCode[1][0] = reader.read(4);
    picture.fCode[1][1] = reader.read(4);

    picture.intraDcPrecision = reader.read(2);
    picture.pictureStructure = reader.read(2);
    picture.topFieldFirst = reader.readFlag();
    picture.framePredFrameDct = reader.readFlag();
    picture.concealmentMotionVectors = reader.readFlag();
    picture.qScaleType = reader.readFlag();
    picture.intraVlcFormat = reader.readFlag();
    picture.alternateScan = reader.readFlag();
    picture.repeatFirstField = reader.readFlag();
    picture.chroma420Type = reader.readFlag();
    picture.progressiveFrame = reader.readFlag();
    picture.compositeDisplayFlag = reader.readFlag();

    if (picture.compositeDisplayFlag) {
        reader.read(1); // v_axis
        reader.read(3); // field_sequence
        reader.read(1); // sub_carrier
        reader.read(7); // burst_amplitude
        reader.read(8); // sub_carrier_phase
    }

    if (picture.pictureStructure === 0) {
        throw new BitstreamError('picture_structure 0 is reserved', offset);
    }

    // A frame picture that claims to be progressive must also use frame prediction and
    // frame DCT. If this ever fires, either the stream is malformed or the parse has
    // desynchronised, and both are better caught here than as corrupt pixels later.
    if (picture.progressiveFrame && !picture.framePredFrameDct) {
        throw new BitstreamError(
            'progressive_frame=1 requires frame_pred_frame_dct=1; likely lost sync',
            offset
        );
    }

    picture.hasCodingExtension = true;
    return picture;
}

/**
 * Number of macroblock rows in this picture.
 *
 * A field picture covers half the frame's rows, so this is NOT simply the frame's
 * macroblock height. Using the frame value for a field picture walks off the end of the
 * slice structure.
 */
export function pictureMbHeight(sequence, picture) {
    return picture.isFramePicture ? sequence.mbHeight : (sequence.mbHeight + 1) >> 1;
}
