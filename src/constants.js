// Constants from ISO/IEC 13818-2 (MPEG-2 Video) and ISO/IEC 13818-1 (Systems).

// ---------------------------------------------------------------------------------------
// Start codes. Every one is preceded by the three-byte prefix 00 00 01.
// ---------------------------------------------------------------------------------------

export const START_CODE_PREFIX = 0x000001;

export const PICTURE_START_CODE = 0x00;
// 0x01..0xAF are slice start codes; the value carries the slice's vertical position.
export const SLICE_START_CODE_MIN = 0x01;
export const SLICE_START_CODE_MAX = 0xaf;
export const USER_DATA_START_CODE = 0xb2;
export const SEQUENCE_HEADER_CODE = 0xb3;
export const SEQUENCE_ERROR_CODE = 0xb4;
export const EXTENSION_START_CODE = 0xb5;
export const SEQUENCE_END_CODE = 0xb7;
export const GROUP_START_CODE = 0xb8;

// ---------------------------------------------------------------------------------------
// Extension identifiers, carried in the 4 bits after an extension start code.
// ---------------------------------------------------------------------------------------

export const EXT_SEQUENCE = 0x1;
export const EXT_SEQUENCE_DISPLAY = 0x2;
export const EXT_QUANT_MATRIX = 0x3;
export const EXT_COPYRIGHT = 0x4;
export const EXT_SEQUENCE_SCALABLE = 0x5;
export const EXT_PICTURE_DISPLAY = 0x7;
export const EXT_PICTURE_CODING = 0x8;
export const EXT_PICTURE_SPATIAL_SCALABLE = 0x9;
export const EXT_PICTURE_TEMPORAL_SCALABLE = 0xa;

// ---------------------------------------------------------------------------------------
// Picture coding types.
// ---------------------------------------------------------------------------------------

export const PICTURE_TYPE_I = 1;
export const PICTURE_TYPE_P = 2;
export const PICTURE_TYPE_B = 3;
export const PICTURE_TYPE_D = 4; // MPEG-1 only; not valid in MPEG-2.

export const PICTURE_TYPE_NAME = { 1: 'I', 2: 'P', 3: 'B', 4: 'D' };

// ---------------------------------------------------------------------------------------
// Picture structure.
//
// A "frame picture" codes both fields together. A field picture codes one field, and two
// complementary field pictures combine into one displayed frame.
// ---------------------------------------------------------------------------------------

export const PICTURE_STRUCTURE_TOP_FIELD = 1;
export const PICTURE_STRUCTURE_BOTTOM_FIELD = 2;
export const PICTURE_STRUCTURE_FRAME = 3;

export const PICTURE_STRUCTURE_NAME = {
    0: 'reserved',
    1: 'top field',
    2: 'bottom field',
    3: 'frame',
};

// ---------------------------------------------------------------------------------------
// Chroma format. Only 4:2:0 is in scope; the others are detected so they can be rejected
// with a clear error rather than decoded into garbage.
// ---------------------------------------------------------------------------------------

export const CHROMA_420 = 1;
export const CHROMA_422 = 2;
export const CHROMA_444 = 3;

export const CHROMA_FORMAT_NAME = { 0: 'reserved', 1: '4:2:0', 2: '4:2:2', 3: '4:4:4' };

// ---------------------------------------------------------------------------------------
// Profile and level, from profile_and_level_indication in the sequence extension.
// The byte is an escape bit, then 3 bits of profile and 4 bits of level.
// ---------------------------------------------------------------------------------------

export const PROFILE_HIGH = 1;
export const PROFILE_SPATIALLY_SCALABLE = 2;
export const PROFILE_SNR_SCALABLE = 3;
export const PROFILE_MAIN = 4;
export const PROFILE_SIMPLE = 5;

export const PROFILE_NAME = {
    1: 'High',
    2: 'Spatially Scalable',
    3: 'SNR Scalable',
    4: 'Main',
    5: 'Simple',
};

export const LEVEL_HIGH = 4;
export const LEVEL_HIGH_1440 = 6;
export const LEVEL_MAIN = 8;
export const LEVEL_LOW = 10;

export const LEVEL_NAME = { 4: 'High', 6: 'High 1440', 8: 'Main', 10: 'Low' };

/**
 * Largest frame dimension this decoder will allocate buffers for.
 *
 * A resource limit, not a conformance check, and deliberately far above any frame an MPEG-2
 * level permits so that no real stream meets it. horizontal_size and vertical_size are 14-bit
 * fields, so a corrupt or hostile sequence header can ask for roughly 16383x16383, which is
 * around 400 MB for one frame buffer and several times that once the pool fills. The cap is
 * what turns that into a typed error instead of an out-of-memory crash.
 */
export const MAX_FRAME_DIMENSION = 4096;

// ---------------------------------------------------------------------------------------
// Frame rate. The coded value is an index; codes 1..8 are defined and 0 and 9..15 are not.
// MPEG-2 may further scale these with extension_n / extension_d from the sequence
// extension, which is how pulldown-adjusted rates are signalled.
// ---------------------------------------------------------------------------------------

export const FRAME_RATE_TABLE = [
    null,
    { num: 24000, den: 1001 },
    { num: 24, den: 1 },
    { num: 25, den: 1 },
    { num: 30000, den: 1001 },
    { num: 30, den: 1 },
    { num: 50, den: 1 },
    { num: 60000, den: 1001 },
    { num: 60, den: 1 },
];

// ---------------------------------------------------------------------------------------
// Aspect ratio.
//
// Note this is a DISPLAY aspect ratio in MPEG-2. The same field in MPEG-1 held a PIXEL
// aspect ratio, so reusing MPEG-1 tables here produces wrong display geometry.
// ---------------------------------------------------------------------------------------

export const ASPECT_RATIO_TABLE = [
    null,
    { name: 'square pixels', num: 1, den: 1 },
    { name: '4:3', num: 4, den: 3 },
    { name: '16:9', num: 16, den: 9 },
    { name: '2.21:1', num: 221, den: 100 },
];

// ---------------------------------------------------------------------------------------
// Systems layer (ISO/IEC 13818-1), needed by the Program and Transport stream demuxers.
// ---------------------------------------------------------------------------------------

export const PACK_START_CODE = 0xba;
export const SYSTEM_HEADER_START_CODE = 0xbb;
export const PROGRAM_STREAM_MAP = 0xbc;
export const PRIVATE_STREAM_1 = 0xbd;
export const PADDING_STREAM = 0xbe;
export const PRIVATE_STREAM_2 = 0xbf;
export const PROGRAM_END_CODE = 0xb9;

/** Video PES stream ids occupy 0xE0..0xEF. */
export const VIDEO_STREAM_ID_MIN = 0xe0;
export const VIDEO_STREAM_ID_MAX = 0xef;
/** Audio PES stream ids occupy 0xC0..0xDF. Demuxed away and discarded. */
export const AUDIO_STREAM_ID_MIN = 0xc0;
export const AUDIO_STREAM_ID_MAX = 0xdf;

export const TS_SYNC_BYTE = 0x47;
export const TS_PACKET_SIZE = 188;
/** M2TS/BDAV prefixes each packet with a 4-byte arrival timecode. */
export const TS_PACKET_SIZE_M2TS = 192;
/** DVB packets with Reed-Solomon parity appended. */
export const TS_PACKET_SIZE_RS = 204;

export const TS_STREAM_TYPE_MPEG1_VIDEO = 0x01;
export const TS_STREAM_TYPE_MPEG2_VIDEO = 0x02;
