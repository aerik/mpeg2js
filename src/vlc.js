// Variable length code tables and decoder (ISO/IEC 13818-2 Annex B).
//
// Tables are written as bit strings rather than packed numbers. That costs a little startup
// time to build the lookups, and buys the ability to read a table entry and check it against
// the specification by eye. Given that a single wrong entry produces subtly wrong pixels
// rather than an obvious failure, that trade is worth making.
//
// Decoding uses a two-level lookup: peek PRIMARY_BITS and resolve short codes immediately;
// longer codes escape into a small secondary table. Flat single-level tables would need
// 65536 entries for the coefficient tables, which is a lot of memory to carry around for
// no gain.

import { BitstreamError } from './errors.js';

/** Bits resolved by the first-level lookup. */
const PRIMARY_BITS = 9;

/** Returned by coefficient tables instead of a run/level pair. */
export const VLC_END_OF_BLOCK = -1;
export const VLC_ESCAPE = -2;
/** Returned by macroblock_address_increment for the escape code, which adds 33. */
export const VLC_MACROBLOCK_ESCAPE = -3;
/** No code matched. Always a stream error or lost synchronisation. */
export const VLC_INVALID = -0x7fffffff;

export class Vlc {
    /**
     * @param {string} name for diagnostics
     * @param {Array<[string, number]>} entries [bit string, payload]
     */
    constructor(name, entries) {
        this.name = name;
        this.entries = entries;

        let maxLength = 0;
        for (const [code] of entries) maxLength = Math.max(maxLength, code.length);
        this.maxLength = maxLength;
        this.primaryBits = Math.min(PRIMARY_BITS, maxLength);
        this.secondaryBits = Math.max(0, maxLength - this.primaryBits);

        // Packed as (length << 24) | (payloadIndex + 1); 0 means "no code here".
        // Negative marks an escape into secondary[-value - 1].
        this.primary = new Int32Array(1 << this.primaryBits);
        this.payloads = [];
        this.secondary = [];

        this._build(entries);
    }

    _build(entries) {
        const pending = new Map(); // primary prefix -> entries needing a secondary table

        for (const [code, payload] of entries) {
            const bits = code.replace(/\s+/g, '');
            const length = bits.length;
            const value = parseInt(bits, 2);
            const payloadIndex = this.payloads.push(payload) - 1;

            if (length <= this.primaryBits) {
                // Fill every primary slot whose high bits match this code.
                const shift = this.primaryBits - length;
                const base = value << shift;
                const packed = (length << 24) | (payloadIndex + 1);
                for (let i = 0; i < 1 << shift; i++) {
                    this.primary[base + i] = packed;
                }
            } else {
                const prefix = value >>> (length - this.primaryBits);
                if (!pending.has(prefix)) pending.set(prefix, []);
                pending.get(prefix).push({ bits, length, payloadIndex });
            }
        }

        for (const [prefix, group] of pending) {
            const table = new Int32Array(1 << this.secondaryBits);
            for (const { length, bits, payloadIndex } of group) {
                const remaining = length - this.primaryBits;
                const suffix = parseInt(bits.slice(this.primaryBits), 2);
                const shift = this.secondaryBits - remaining;
                const base = suffix << shift;
                const packed = (length << 24) | (payloadIndex + 1);
                for (let i = 0; i < 1 << shift; i++) {
                    table[base + i] = packed;
                }
            }
            this.secondary.push(table);
            this.primary[prefix] = -this.secondary.length; // -1 based, so never 0
        }
    }

    /**
     * Decode one symbol. Returns the payload, or VLC_INVALID if no code matched.
     * On a valid match the reader is advanced by exactly the code length.
     */
    decode(reader) {
        let packed = this.primary[reader.peek(this.primaryBits)];

        if (packed < 0) {
            const table = this.secondary[-packed - 1];
            // Peeking the full width is safe: the reader zero-pads past the end.
            const full = reader.peek(this.maxLength);
            packed = table[full & ((1 << this.secondaryBits) - 1)];
        }

        if (packed === 0) return VLC_INVALID;

        reader.skip(packed >>> 24);
        return this.payloads[(packed & 0xffffff) - 1];
    }

    /** Decode, throwing rather than returning a sentinel. */
    decodeOrThrow(reader, context) {
        const value = this.decode(reader);
        if (value === VLC_INVALID) {
            throw new BitstreamError(
                `invalid ${this.name} code${context ? ` in ${context}` : ''}`,
                reader.byteOffset
            );
        }
        return value;
    }
}

// =======================================================================================
// Table B.1 - macroblock_address_increment
// =======================================================================================

export const VLC_MACROBLOCK_ADDRESS_INCREMENT = new Vlc('macroblock_address_increment', [
    ['1', 1],
    ['011', 2],
    ['010', 3],
    ['0011', 4],
    ['0010', 5],
    ['00011', 6],
    ['00010', 7],
    ['0000111', 8],
    ['0000110', 9],
    ['00001011', 10],
    ['00001010', 11],
    ['00001001', 12],
    ['00001000', 13],
    ['00000111', 14],
    ['00000110', 15],
    ['0000010111', 16],
    ['0000010110', 17],
    ['0000010101', 18],
    ['0000010100', 19],
    ['0000010011', 20],
    ['0000010010', 21],
    ['00000100011', 22],
    ['00000100010', 23],
    ['00000100001', 24],
    ['00000100000', 25],
    ['00000011111', 26],
    ['00000011110', 27],
    ['00000011101', 28],
    ['00000011100', 29],
    ['00000011011', 30],
    ['00000011010', 31],
    ['00000011001', 32],
    ['00000011000', 33],
    // Adds 33 and may repeat. Note the "macroblock stuffing" code that MPEG-1 defined does
    // not exist in MPEG-2.
    ['00000001000', VLC_MACROBLOCK_ESCAPE],
]);

// =======================================================================================
// Tables B.2 to B.4 - macroblock_type
//
// Payload is a bit set, so the flags can be tested without a lookup object per macroblock.
// =======================================================================================

export const MB_QUANT = 1 << 0;
export const MB_MOTION_FORWARD = 1 << 1;
export const MB_MOTION_BACKWARD = 1 << 2;
export const MB_PATTERN = 1 << 3;
export const MB_INTRA = 1 << 4;

/** Table B.2, I pictures. */
export const VLC_MACROBLOCK_TYPE_I = new Vlc('macroblock_type (I)', [
    ['1', MB_INTRA],
    ['01', MB_QUANT | MB_INTRA],
]);

/** Table B.3, P pictures. */
export const VLC_MACROBLOCK_TYPE_P = new Vlc('macroblock_type (P)', [
    ['1', MB_MOTION_FORWARD | MB_PATTERN],
    ['01', MB_PATTERN],
    ['001', MB_MOTION_FORWARD],
    ['00011', MB_INTRA],
    ['00010', MB_QUANT | MB_MOTION_FORWARD | MB_PATTERN],
    ['00001', MB_QUANT | MB_PATTERN],
    ['000001', MB_QUANT | MB_INTRA],
]);

/** Table B.4, B pictures. */
export const VLC_MACROBLOCK_TYPE_B = new Vlc('macroblock_type (B)', [
    ['10', MB_MOTION_FORWARD | MB_MOTION_BACKWARD],
    ['11', MB_MOTION_FORWARD | MB_MOTION_BACKWARD | MB_PATTERN],
    ['010', MB_MOTION_BACKWARD],
    ['011', MB_MOTION_BACKWARD | MB_PATTERN],
    ['0010', MB_MOTION_FORWARD],
    ['0011', MB_MOTION_FORWARD | MB_PATTERN],
    ['00011', MB_INTRA],
    ['00010', MB_QUANT | MB_MOTION_FORWARD | MB_MOTION_BACKWARD | MB_PATTERN],
    ['000011', MB_QUANT | MB_MOTION_FORWARD | MB_PATTERN],
    ['000010', MB_QUANT | MB_MOTION_BACKWARD | MB_PATTERN],
    ['000001', MB_QUANT | MB_INTRA],
]);

// =======================================================================================
// Table B.9 - coded_block_pattern
//
// cbp bit 5 is block 0 and bit 0 is block 5, so a block is coded when
// cbp & (1 << (5 - blockIndex)).
// =======================================================================================

export const VLC_CODED_BLOCK_PATTERN = new Vlc('coded_block_pattern', [
    ['111', 60],
    ['1101', 4],
    ['1100', 8],
    ['1011', 16],
    ['1010', 32],
    ['10011', 12],
    ['10010', 48],
    ['10001', 20],
    ['10000', 40],
    ['01111', 28],
    ['01110', 44],
    ['01101', 52],
    ['01100', 56],
    ['01011', 1],
    ['01010', 61],
    ['01001', 2],
    ['01000', 62],
    ['001111', 24],
    ['001110', 36],
    ['001101', 3],
    ['001100', 63],
    ['0010111', 5],
    ['0010110', 9],
    ['0010101', 17],
    ['0010100', 33],
    ['0010011', 6],
    ['0010010', 10],
    ['0010001', 18],
    ['0010000', 34],
    ['00011111', 7],
    ['00011110', 11],
    ['00011101', 19],
    ['00011100', 35],
    ['00011011', 13],
    ['00011010', 49],
    ['00011001', 21],
    ['00011000', 41],
    ['00010111', 14],
    ['00010110', 50],
    ['00010101', 22],
    ['00010100', 42],
    ['00010011', 15],
    ['00010010', 51],
    ['00010001', 23],
    ['00010000', 43],
    ['00001111', 25],
    ['00001110', 37],
    ['00001101', 26],
    ['00001100', 38],
    ['00001011', 29],
    ['00001010', 45],
    ['00001001', 53],
    ['00001000', 57],
    ['00000111', 30],
    ['00000110', 46],
    ['00000101', 54],
    ['00000100', 58],
    ['000000111', 31],
    ['000000110', 47],
    ['000000101', 55],
    ['000000100', 59],
    ['000000011', 27],
    ['000000010', 39],
    // cbp 0 exists only for 4:2:2 and 4:4:4, which are out of scope. Included so that an
    // out-of-scope stream fails on the chroma format check rather than as a bad VLC.
    ['000000001', 0],
]);

// =======================================================================================
// Table B.10 - motion_code, and Table B.11 - dmvector
// =======================================================================================

export const VLC_MOTION_CODE = new Vlc('motion_code', [
    ['00000011001', -16],
    ['00000011011', -15],
    ['00000011101', -14],
    ['00000011111', -13],
    ['00000100001', -12],
    ['00000100011', -11],
    ['0000010011', -10],
    ['0000010101', -9],
    ['0000010111', -8],
    ['00000111', -7],
    ['00001001', -6],
    ['00001011', -5],
    ['0000111', -4],
    ['00011', -3],
    ['0011', -2],
    ['011', -1],
    ['1', 0],
    ['010', 1],
    ['0010', 2],
    ['00010', 3],
    ['0000110', 4],
    ['00001010', 5],
    ['00001000', 6],
    ['00000110', 7],
    ['0000010110', 8],
    ['0000010100', 9],
    ['0000010010', 10],
    ['00000100010', 11],
    ['00000100000', 12],
    ['00000011110', 13],
    ['00000011100', 14],
    ['00000011010', 15],
    ['00000011000', 16],
]);

export const VLC_DMVECTOR = new Vlc('dmvector', [
    ['0', 0],
    ['10', 1],
    ['11', -1],
]);

// =======================================================================================
// Tables B.12 and B.13 - DC size for intra blocks
//
// MPEG-2 extends these to size 11; MPEG-1 stopped at 8. The extra entries only occur when
// intra_dc_precision is greater than zero, so an MPEG-1 table passes every 8-bit test and
// then desynchronises on the first higher-precision stream.
// =======================================================================================

export const VLC_DCT_DC_SIZE_LUMINANCE = new Vlc('dct_dc_size_luminance', [
    ['100', 0],
    ['00', 1],
    ['01', 2],
    ['101', 3],
    ['110', 4],
    ['1110', 5],
    ['11110', 6],
    ['111110', 7],
    ['1111110', 8],
    ['11111110', 9],
    ['111111110', 10],
    ['111111111', 11],
]);

export const VLC_DCT_DC_SIZE_CHROMINANCE = new Vlc('dct_dc_size_chrominance', [
    ['00', 0],
    ['01', 1],
    ['10', 2],
    ['110', 3],
    ['1110', 4],
    ['11110', 5],
    ['111110', 6],
    ['1111110', 7],
    ['11111110', 8],
    ['111111110', 9],
    ['1111111110', 10],
    ['1111111111', 11],
]);

// =======================================================================================
// Tables B.14 and B.15 - DCT coefficients
//
// Payload packs run and level as (run << 8) | level. The sign is a separate bit read after
// the code, so level here is always positive.
//
// Table selection (Table 7-3): intra blocks use B.15 when intra_vlc_format is 1, otherwise
// B.14. Non-intra blocks ALWAYS use B.14, whatever intra_vlc_format says.
// =======================================================================================

const rl = (run, level) => (run << 8) | level;

/**
 * Table B.14 entries shared between the normal and first-coefficient variants.
 * The two differ only in how a leading '1' is interpreted, handled below.
 */
const TABLE_B14_COMMON = [
    ['011', rl(1, 1)],
    ['0100', rl(0, 2)],
    ['0101', rl(2, 1)],
    ['00101', rl(0, 3)],
    ['00111', rl(3, 1)],
    ['00110', rl(4, 1)],
    ['000110', rl(1, 2)],
    ['000111', rl(5, 1)],
    ['000101', rl(6, 1)],
    ['000100', rl(7, 1)],
    ['0000110', rl(0, 4)],
    ['0000100', rl(2, 2)],
    ['0000111', rl(8, 1)],
    ['0000101', rl(9, 1)],
    ['000001', VLC_ESCAPE],
    ['00100110', rl(0, 5)],
    ['00100001', rl(0, 6)],
    ['00100101', rl(1, 3)],
    ['00100100', rl(3, 2)],
    ['00100111', rl(10, 1)],
    ['00100011', rl(11, 1)],
    ['00100010', rl(12, 1)],
    ['00100000', rl(13, 1)],
    ['0000001010', rl(0, 7)],
    ['0000001100', rl(1, 4)],
    ['0000001011', rl(2, 3)],
    ['0000001111', rl(4, 2)],
    ['0000001001', rl(5, 2)],
    ['0000001110', rl(14, 1)],
    ['0000001101', rl(15, 1)],
    ['0000001000', rl(16, 1)],
    ['000000011101', rl(0, 8)],
    ['000000011000', rl(0, 9)],
    ['000000010011', rl(0, 10)],
    ['000000010000', rl(0, 11)],
    ['000000011011', rl(1, 5)],
    ['000000010100', rl(2, 4)],
    ['000000011100', rl(3, 3)],
    ['000000010010', rl(4, 3)],
    ['000000011110', rl(6, 2)],
    ['000000010101', rl(7, 2)],
    ['000000010001', rl(8, 2)],
    ['000000011111', rl(17, 1)],
    ['000000011010', rl(18, 1)],
    ['000000011001', rl(19, 1)],
    ['000000010111', rl(20, 1)],
    ['000000010110', rl(21, 1)],
    ['0000000011010', rl(0, 12)],
    ['0000000011001', rl(0, 13)],
    ['0000000011000', rl(0, 14)],
    ['0000000010111', rl(0, 15)],
    ['0000000010110', rl(1, 6)],
    ['0000000010101', rl(1, 7)],
    ['0000000010100', rl(2, 5)],
    ['0000000010011', rl(3, 4)],
    ['0000000010010', rl(5, 3)],
    ['0000000010001', rl(9, 2)],
    ['0000000010000', rl(10, 2)],
    ['0000000011111', rl(22, 1)],
    ['0000000011110', rl(23, 1)],
    ['0000000011101', rl(24, 1)],
    ['0000000011100', rl(25, 1)],
    ['0000000011011', rl(26, 1)],
    ['00000000011111', rl(0, 16)],
    ['00000000011110', rl(0, 17)],
    ['00000000011101', rl(0, 18)],
    ['00000000011100', rl(0, 19)],
    ['00000000011011', rl(0, 20)],
    ['00000000011010', rl(0, 21)],
    ['00000000011001', rl(0, 22)],
    ['00000000011000', rl(0, 23)],
    ['00000000010111', rl(0, 24)],
    ['00000000010110', rl(0, 25)],
    ['00000000010101', rl(0, 26)],
    ['00000000010100', rl(0, 27)],
    ['00000000010011', rl(0, 28)],
    ['00000000010010', rl(0, 29)],
    ['00000000010001', rl(0, 30)],
    ['00000000010000', rl(0, 31)],
    ['000000000011000', rl(0, 32)],
    ['000000000010111', rl(0, 33)],
    ['000000000010110', rl(0, 34)],
    ['000000000010101', rl(0, 35)],
    ['000000000010100', rl(0, 36)],
    ['000000000010011', rl(0, 37)],
    ['000000000010010', rl(0, 38)],
    ['000000000010001', rl(0, 39)],
    ['000000000010000', rl(0, 40)],
    ['000000000011111', rl(1, 8)],
    ['000000000011110', rl(1, 9)],
    ['000000000011101', rl(1, 10)],
    ['000000000011100', rl(1, 11)],
    ['000000000011011', rl(1, 12)],
    ['000000000011010', rl(1, 13)],
    ['000000000011001', rl(1, 14)],
    ['0000000000010011', rl(1, 15)],
    ['0000000000010010', rl(1, 16)],
    ['0000000000010001', rl(1, 17)],
    ['0000000000010000', rl(1, 18)],
    ['0000000000010100', rl(6, 3)],
    ['0000000000011010', rl(11, 2)],
    ['0000000000011001', rl(12, 2)],
    ['0000000000011000', rl(13, 2)],
    ['0000000000010111', rl(14, 2)],
    ['0000000000010110', rl(15, 2)],
    ['0000000000010101', rl(16, 2)],
    ['0000000000011111', rl(27, 1)],
    ['0000000000011110', rl(28, 1)],
    ['0000000000011101', rl(29, 1)],
    ['0000000000011100', rl(30, 1)],
    ['0000000000011011', rl(31, 1)],
];

/**
 * Table B.14 as used for every coefficient except the first of a non-intra block:
 * '10' is end of block and '11' is run 0 level 1.
 */
export const VLC_DCT_COEFF_TABLE0 = new Vlc('dct_coefficient (table 0)', [
    ['10', VLC_END_OF_BLOCK],
    ['11', rl(0, 1)],
    ...TABLE_B14_COMMON,
]);

/**
 * Table B.14 modified for the FIRST coefficient of a non-intra block.
 *
 * There, a leading '1' means run 0 level 1 outright, because end of block cannot legally
 * be the first code of a block (such a block would simply not be coded), so no ambiguity
 * arises. Intra blocks never use this variant: their first coefficient is the DC, coded
 * separately, so the first code that reaches this table is already the second coefficient.
 */
export const VLC_DCT_COEFF_TABLE0_FIRST = new Vlc('dct_coefficient (table 0, first)', [
    ['1', rl(0, 1)],
    ...TABLE_B14_COMMON,
]);

/** Table B.15, used for intra blocks when intra_vlc_format is 1. */
export const VLC_DCT_COEFF_TABLE1 = new Vlc('dct_coefficient (table 1)', [
    ['0110', VLC_END_OF_BLOCK],
    ['10', rl(0, 1)],
    ['010', rl(1, 1)],
    ['110', rl(0, 2)],
    ['00101', rl(2, 1)],
    ['0111', rl(0, 3)],
    ['00111', rl(3, 1)],
    ['000110', rl(4, 1)],
    ['00110', rl(1, 2)],
    ['000111', rl(5, 1)],
    ['0000110', rl(6, 1)],
    ['0000100', rl(7, 1)],
    ['11100', rl(0, 4)],
    ['0000111', rl(2, 2)],
    ['0000101', rl(8, 1)],
    ['1111000', rl(9, 1)],
    ['000001', VLC_ESCAPE],
    ['11101', rl(0, 5)],
    ['000101', rl(0, 6)],
    ['1111001', rl(1, 3)],
    ['00100110', rl(3, 2)],
    ['1111010', rl(10, 1)],
    ['00100001', rl(11, 1)],
    ['00100101', rl(12, 1)],
    ['00100100', rl(13, 1)],
    ['000100', rl(0, 7)],
    ['00100111', rl(1, 4)],
    ['11111100', rl(2, 3)],
    ['11111101', rl(4, 2)],
    ['000000100', rl(5, 2)],
    ['000000101', rl(14, 1)],
    ['000000111', rl(15, 1)],
    ['0000001101', rl(16, 1)],
    ['1111011', rl(0, 8)],
    ['1111100', rl(0, 9)],
    ['00100011', rl(0, 10)],
    ['00100010', rl(0, 11)],
    ['00100000', rl(1, 5)],
    ['0000001100', rl(2, 4)],
    ['000000011100', rl(3, 3)],
    ['000000010010', rl(4, 3)],
    ['000000011110', rl(6, 2)],
    ['000000010101', rl(7, 2)],
    ['000000010001', rl(8, 2)],
    ['000000011111', rl(17, 1)],
    ['000000011010', rl(18, 1)],
    ['000000011001', rl(19, 1)],
    ['000000010111', rl(20, 1)],
    ['000000010110', rl(21, 1)],
    ['11111010', rl(0, 12)],
    ['11111011', rl(0, 13)],
    ['11111110', rl(0, 14)],
    ['11111111', rl(0, 15)],
    ['0000000010110', rl(1, 6)],
    ['0000000010101', rl(1, 7)],
    ['0000000010100', rl(2, 5)],
    ['0000000010011', rl(3, 4)],
    ['0000000010010', rl(5, 3)],
    ['0000000010001', rl(9, 2)],
    ['0000000010000', rl(10, 2)],
    ['0000000011111', rl(22, 1)],
    ['0000000011110', rl(23, 1)],
    ['0000000011101', rl(24, 1)],
    ['0000000011100', rl(25, 1)],
    ['0000000011011', rl(26, 1)],
    ['00000000011111', rl(0, 16)],
    ['00000000011110', rl(0, 17)],
    ['00000000011101', rl(0, 18)],
    ['00000000011100', rl(0, 19)],
    ['00000000011011', rl(0, 20)],
    ['00000000011010', rl(0, 21)],
    ['00000000011001', rl(0, 22)],
    ['00000000011000', rl(0, 23)],
    ['00000000010111', rl(0, 24)],
    ['00000000010110', rl(0, 25)],
    ['00000000010101', rl(0, 26)],
    ['00000000010100', rl(0, 27)],
    ['00000000010011', rl(0, 28)],
    ['00000000010010', rl(0, 29)],
    ['00000000010001', rl(0, 30)],
    ['00000000010000', rl(0, 31)],
    ['000000000011000', rl(0, 32)],
    ['000000000010111', rl(0, 33)],
    ['000000000010110', rl(0, 34)],
    ['000000000010101', rl(0, 35)],
    ['000000000010100', rl(0, 36)],
    ['000000000010011', rl(0, 37)],
    ['000000000010010', rl(0, 38)],
    ['000000000010001', rl(0, 39)],
    ['000000000010000', rl(0, 40)],
    ['000000000011111', rl(1, 8)],
    ['000000000011110', rl(1, 9)],
    ['000000000011101', rl(1, 10)],
    ['000000000011100', rl(1, 11)],
    ['000000000011011', rl(1, 12)],
    ['000000000011010', rl(1, 13)],
    ['000000000011001', rl(1, 14)],
    ['0000000000010011', rl(1, 15)],
    ['0000000000010010', rl(1, 16)],
    ['0000000000010001', rl(1, 17)],
    ['0000000000010000', rl(1, 18)],
    ['0000000000010100', rl(6, 3)],
    ['0000000000011010', rl(11, 2)],
    ['0000000000011001', rl(12, 2)],
    ['0000000000011000', rl(13, 2)],
    ['0000000000010111', rl(14, 2)],
    ['0000000000010110', rl(15, 2)],
    ['0000000000010101', rl(16, 2)],
    ['0000000000011111', rl(27, 1)],
    ['0000000000011110', rl(28, 1)],
    ['0000000000011101', rl(29, 1)],
    ['0000000000011100', rl(30, 1)],
    ['0000000000011011', rl(31, 1)],
]);

/** Unpack a coefficient payload. */
export const vlcRun = (payload) => payload >> 8;
export const vlcLevel = (payload) => payload & 0xff;
