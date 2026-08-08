// Public entry point.
//
// The pixel decoder, renderer and player arrive in later milestones. What is exported today
// is the structural layer: container handling, header parsing and stream indexing.

export { openStream } from './source.js';

export {
    Mpeg2Error,
    UnsupportedStreamError,
    BitstreamError,
    InternalError,
} from './errors.js';

export { indexStream, StreamIndex } from './gop-index.js';

export {
    SequenceState,
    parseSequenceHeader,
    parseSequenceExtension,
    parseSequenceDisplayExtension,
    parseQuantMatrixExtension,
    validateSequence,
} from './sequence.js';

export {
    PictureState,
    GopState,
    parsePictureHeader,
    parsePictureCodingExtension,
    parseGopHeader,
    pictureMbHeight,
    F_CODE_UNUSED,
} from './picture.js';

export { BitReader, findStartCode, findStartCodeWhere } from './bitreader.js';

export {
    detectContainer,
    detectTransportLayout,
    CONTAINER_ELEMENTARY,
    CONTAINER_PROGRAM,
    CONTAINER_TRANSPORT,
    CONTAINER_UNKNOWN,
} from './demux/detect.js';

export { demuxProgramStream } from './demux/program.js';
export { demuxElementaryStream } from './demux/elementary.js';

export {
    SCAN_ZIGZAG,
    SCAN_ALTERNATE,
    DEFAULT_INTRA_QUANTISER_MATRIX,
    DEFAULT_NON_INTRA_QUANTISER_MATRIX,
    NON_LINEAR_QUANTISER_SCALE,
    dezigzag,
    quantiserScale,
} from './tables.js';

export * as constants from './constants.js';
