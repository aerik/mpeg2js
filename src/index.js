// Public entry point.

export { Mpeg2Player } from './player.js';
export { Mpeg2Decoder, decodeToFrames } from './decoder.js';
export { openStream } from './source.js';

export { createRenderer, Canvas2dRenderer } from './render/renderer.js';
export { frameToRgba } from './render/convert.js';

// Off-thread decoding. WorkerDecoder is the main-thread half; DecoderSession is the worker
// half, exported because it is where the logic lives and so where tests drive it.
export { WorkerDecoder } from './worker/client.js';
export { DecoderSession, frameFromMessage } from './worker/session.js';

export { Frame, FramePool, LUMA_BORDER, CHROMA_BORDER } from './frame.js';
export { idct } from './idct.js';
export { BlockDecoder } from './block.js';
export { SliceDecoder } from './slice.js';
export { MotionState, chromaVector420 } from './motion.js';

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
