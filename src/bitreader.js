// Bit-level reader for MPEG-2 bitstreams, plus start-code scanning.
//
// MPEG-2 packs fields at arbitrary bit positions, most significant bit first, so a byte
// reader is not enough. This keeps a 32-bit most-significant-bit-aligned cache and refills
// it a byte at a time.
//
// Everything uses >>> rather than >>. A cache value with bit 31 set is a negative number
// under >>, and every shift after that would be wrong. This is the single easiest way to
// introduce a bug here that only appears on high-bitrate content.
//
// Reads are limited to 25 bits at a time. The refill guarantees at least 25 valid bits are
// present, and JavaScript shift counts are taken modulo 32, so a 32-bit shift would
// silently become a no-op. Every field in MPEG-2 fits within 25 bits; the one 32-bit
// quantity, a start code, is read byte-wise instead.

import { BitstreamError } from './errors.js';
import { START_CODE_PREFIX } from './constants.js';

/** Maximum bits readable in one call. See the note above about shift counts. */
export const MAX_READ_BITS = 25;

export class BitReader {
    /**
     * @param {Uint8Array} data
     * @param {number} [start] first byte to read
     * @param {number} [end] one past the last byte to read
     */
    constructor(data, start = 0, end = data.length) {
        this.data = data;
        this.start = start;
        this.end = end;

        this.pos = start;      // next byte to pull into the cache
        this.cache = 0;        // MSB-aligned, always treated as unsigned
        this.cacheBits = 0;    // number of valid bits currently in the cache
        this.overrun = false;  // set once a read went past the end of the data
    }

    /** Absolute bit position from `start`. */
    get bitPosition() {
        return (this.pos - this.start) * 8 - this.cacheBits;
    }

    /** Byte offset into the underlying array of the next unread bit's byte. */
    get byteOffset() {
        return this.start + (this.bitPosition >> 3);
    }

    get bitsRemaining() {
        return (this.end - this.start) * 8 - this.bitPosition;
    }

    get isByteAligned() {
        return (this.bitPosition & 7) === 0;
    }

    _fill() {
        while (this.cacheBits <= 24 && this.pos < this.end) {
            // 24 - cacheBits is 24, 16, 8, then 0. Never negative, so no wrap-around.
            this.cache = (this.cache | (this.data[this.pos++] << (24 - this.cacheBits))) >>> 0;
            this.cacheBits += 8;
        }
    }

    /**
     * Look at the next `n` bits without consuming them.
     * Past the end of data this reads as zeros and sets `overrun`.
     */
    peek(n) {
        this._fill();
        if (this.cacheBits < n) this.overrun = true;
        return this.cache >>> (32 - n);
    }

    /** Consume and return the next `n` bits (1..25). */
    read(n) {
        const value = this.peek(n);
        // n is at most 25, so this shift is well defined.
        this.cache = (this.cache << n) >>> 0;
        this.cacheBits -= n;
        return value;
    }

    /** Consume a single bit as a number (0 or 1). */
    read1() {
        return this.read(1);
    }

    /** Consume a single bit as a boolean. */
    readFlag() {
        return this.read(1) === 1;
    }

    /** Read `n` bits as a two's complement signed value. */
    readSigned(n) {
        const value = this.read(n);
        const signBit = 1 << (n - 1);
        return value & signBit ? value - (1 << n) : value;
    }

    /** Jump to an absolute bit position measured from `start`. */
    seekBit(bit) {
        if (bit < 0) throw new BitstreamError('seek before start of data');
        this.pos = this.start + (bit >>> 3);
        this.cache = 0;
        this.cacheBits = 0;
        const partial = bit & 7;
        if (partial) this.read(partial);
    }

    /** Jump to an absolute byte offset in the underlying array. */
    seekByte(offset) {
        this.seekBit((offset - this.start) * 8);
    }

    /** Skip `n` bits. Handles counts larger than a single read. */
    skip(n) {
        if (n <= MAX_READ_BITS) {
            this.read(n);
            return;
        }
        this.seekBit(this.bitPosition + n);
    }

    /** Advance to the next byte boundary. No-op if already aligned. */
    align() {
        const partial = this.bitPosition & 7;
        if (partial) this.skip(8 - partial);
    }

    /**
     * A marker_bit is a spec-mandated 1 bit used to prevent start code emulation. A zero
     * here means we have lost synchronisation, and continuing would produce nonsense that
     * is harder to diagnose than an immediate failure.
     */
    readMarkerBit(context) {
        if (this.read(1) !== 1) {
            throw new BitstreamError(
                `expected marker bit to be 1${context ? ` in ${context}` : ''}; lost sync`,
                this.byteOffset
            );
        }
    }

    /**
     * True when the next 24 bits are a start code prefix. Only meaningful when byte
     * aligned, which is where start codes always sit.
     */
    atStartCode() {
        return this.bitsRemaining >= 24 && this.peek(24) === START_CODE_PREFIX;
    }

    /**
     * Byte-align, then advance to the next start code, and consume the 32-bit start code.
     * Returns the start code value (the byte after the prefix), or -1 at end of data.
     */
    nextStartCode() {
        this.align();
        const found = findStartCode(this.data, this.byteOffset, this.end);
        if (found < 0) {
            this.seekByte(this.end);
            return -1;
        }
        this.seekByte(found + 3);
        return this.read(8);
    }
}

/**
 * Find the next `00 00 01` prefix at or after `from`, returning the index of its first
 * zero byte, or -1.
 *
 * Any number of zero bytes may precede a start code as stuffing, so this counts a zero run
 * rather than testing fixed triples. Scanning for the 0x01 and looking backwards is the
 * usual speed trick, but correctness comes first here; this is not a hot path, since the
 * decoder walks structure rather than searching.
 */
export function findStartCode(data, from, end = data.length) {
    let zeros = 0;
    for (let i = Math.max(0, from); i < end; i++) {
        const byte = data[i];
        if (byte === 0) {
            zeros++;
        } else if (byte === 1 && zeros >= 2) {
            return i - 2;
        } else {
            zeros = 0;
        }
    }
    return -1;
}

/**
 * Find the next start code whose code byte satisfies `predicate`.
 * Returns the index of the prefix's first zero byte, or -1.
 */
export function findStartCodeWhere(data, from, predicate, end = data.length) {
    let at = from;
    for (;;) {
        const found = findStartCode(data, at, end);
        if (found < 0) return -1;
        if (found + 3 >= end) return -1;
        if (predicate(data[found + 3])) return found;
        at = found + 3;
    }
}
