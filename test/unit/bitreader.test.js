import test from 'node:test';
import assert from 'node:assert/strict';
import { BitReader, findStartCode, findStartCodeWhere, MAX_READ_BITS } from '../../src/bitreader.js';
import { BitstreamError } from '../../src/errors.js';

const bytes = (...v) => new Uint8Array(v);

test('reads most significant bit first', () => {
    const r = new BitReader(bytes(0b10110010));
    assert.equal(r.read(1), 1);
    assert.equal(r.read(1), 0);
    assert.equal(r.read(1), 1);
    assert.equal(r.read(1), 1);
    assert.equal(r.read(4), 0b0010);
});

test('reads fields that straddle byte boundaries', () => {
    // 1111 0000 | 1010 0101 -> read 4, then 8, then 4
    const r = new BitReader(bytes(0xf0, 0xa5));
    assert.equal(r.read(4), 0xf);
    assert.equal(r.read(8), 0x0a);
    assert.equal(r.read(4), 0x5);
});

test('handles values with the high bit set', () => {
    // The cache is MSB-aligned, so 0xFF... puts bit 31 high. With >> instead of >>> the
    // cache goes negative and every later read is corrupted. This is the specific hazard
    // the implementation note warns about, so it gets an explicit test.
    const r = new BitReader(bytes(0xff, 0xff, 0xff, 0xff, 0x00));
    assert.equal(r.read(8), 0xff);
    assert.equal(r.read(8), 0xff);
    assert.equal(r.read(8), 0xff);
    assert.equal(r.read(8), 0xff);
    assert.equal(r.read(8), 0x00);
});

test('reads the widest supported field correctly with the high bit set', () => {
    const r = new BitReader(bytes(0xff, 0xff, 0xff, 0xff));
    const v = r.read(MAX_READ_BITS);
    assert.equal(v, (1 << MAX_READ_BITS) - 1);
    assert.ok(v > 0, 'must be unsigned');
});

test('peek does not consume', () => {
    const r = new BitReader(bytes(0xab, 0xcd));
    assert.equal(r.peek(8), 0xab);
    assert.equal(r.peek(8), 0xab);
    assert.equal(r.bitPosition, 0);
    assert.equal(r.read(8), 0xab);
    assert.equal(r.bitPosition, 8);
});

test('readSigned sign-extends two\'s complement', () => {
    // 4-bit values: 0111 = 7, 1000 = -8, 1111 = -1
    const r = new BitReader(bytes(0b01111000, 0b11110000));
    assert.equal(r.readSigned(4), 7);
    assert.equal(r.readSigned(4), -8);
    assert.equal(r.readSigned(4), -1);
});

test('bitPosition, byteOffset and alignment track correctly', () => {
    const r = new BitReader(bytes(0x00, 0x11, 0x22, 0x33));
    assert.equal(r.isByteAligned, true);
    r.read(3);
    assert.equal(r.bitPosition, 3);
    assert.equal(r.isByteAligned, false);
    assert.equal(r.byteOffset, 0);
    r.align();
    assert.equal(r.bitPosition, 8);
    assert.equal(r.byteOffset, 1);
    assert.equal(r.isByteAligned, true);
    r.align();
    assert.equal(r.bitPosition, 8, 'align on an aligned reader is a no-op');
});

test('skip handles counts larger than one read', () => {
    const data = new Uint8Array(16);
    data[10] = 0x5a;
    const r = new BitReader(data);
    r.skip(80);
    assert.equal(r.bitPosition, 80);
    assert.equal(r.read(8), 0x5a);
});

test('seekBit repositions and re-reads consistently', () => {
    const r = new BitReader(bytes(0x12, 0x34, 0x56, 0x78));
    r.seekBit(16);
    assert.equal(r.read(8), 0x56);
    r.seekBit(0);
    assert.equal(r.read(8), 0x12);
    r.seekBit(4);
    assert.equal(r.read(8), 0x23, 'unaligned seek reads across the boundary');
});

test('respects an explicit start and end window', () => {
    const r = new BitReader(bytes(0xff, 0x12, 0x34, 0xff), 1, 3);
    assert.equal(r.read(8), 0x12);
    assert.equal(r.read(8), 0x34);
    assert.equal(r.bitsRemaining, 0);
});

test('reading past the end yields zeros and flags overrun', () => {
    const r = new BitReader(bytes(0xff));
    assert.equal(r.read(8), 0xff);
    assert.equal(r.overrun, false);
    assert.equal(r.read(8), 0, 'past the end reads as zero');
    assert.equal(r.overrun, true, 'overrun must be observable, not silent');
});

test('readMarkerBit throws on a zero marker', () => {
    const ok = new BitReader(bytes(0b10000000));
    ok.readMarkerBit('test');

    const bad = new BitReader(bytes(0b00000000));
    assert.throws(() => bad.readMarkerBit('test'), BitstreamError);
});

test('findStartCode locates a plain prefix', () => {
    assert.equal(findStartCode(bytes(0xaa, 0x00, 0x00, 0x01, 0xb3), 0), 1);
});

test('findStartCode tolerates arbitrary zero stuffing', () => {
    // Any number of zero bytes may precede a start code. A fixed three-byte window test
    // still works here, but the run-counting form is what the spec actually describes.
    const data = bytes(0xaa, 0x00, 0x00, 0x00, 0x00, 0x00, 0x01, 0xb8);
    const at = findStartCode(data, 0);
    assert.equal(data[at], 0x00);
    assert.equal(data[at + 1], 0x00);
    assert.equal(data[at + 2], 0x01);
    assert.equal(data[at + 3], 0xb8);
});

test('findStartCode does not match 00 00 00 or 00 01', () => {
    assert.equal(findStartCode(bytes(0x00, 0x00, 0x00, 0x00), 0), -1);
    assert.equal(findStartCode(bytes(0x00, 0x01, 0x00, 0x01), 0), -1);
    assert.equal(findStartCode(bytes(0x01, 0x00, 0x01, 0x00), 0), -1);
});

test('findStartCode returns -1 when absent and respects the end bound', () => {
    assert.equal(findStartCode(bytes(1, 2, 3, 4), 0), -1);
    const data = bytes(0xaa, 0x00, 0x00, 0x01, 0xb3);
    assert.equal(findStartCode(data, 0, 3), -1, 'prefix past the end bound must not match');
});

test('findStartCodeWhere skips codes that do not match the predicate', () => {
    const data = bytes(
        0x00, 0x00, 0x01, 0xb3,  // sequence header
        0x00, 0x00, 0x01, 0x00,  // picture
        0x00, 0x00, 0x01, 0xb8   // group
    );
    assert.equal(findStartCodeWhere(data, 0, (c) => c === 0xb8), 8);
    assert.equal(findStartCodeWhere(data, 0, (c) => c === 0x00), 4);
    assert.equal(findStartCodeWhere(data, 0, (c) => c === 0xff), -1);
});

test('nextStartCode walks consecutive start codes and reports end of data', () => {
    const data = bytes(
        0xff, 0xff,
        0x00, 0x00, 0x01, 0xb3, 0xaa,
        0x00, 0x00, 0x01, 0x00, 0xbb,
        0x00, 0x00, 0x01, 0xb7
    );
    const r = new BitReader(data);
    assert.equal(r.nextStartCode(), 0xb3);
    assert.equal(r.read(8), 0xaa, 'reader is positioned just past the start code');
    assert.equal(r.nextStartCode(), 0x00);
    assert.equal(r.nextStartCode(), 0xb7);
    assert.equal(r.nextStartCode(), -1, 'end of data');
});

test('atStartCode detects the prefix without consuming it', () => {
    const r = new BitReader(bytes(0x00, 0x00, 0x01, 0xb3));
    assert.equal(r.atStartCode(), true);
    assert.equal(r.bitPosition, 0);

    const r2 = new BitReader(bytes(0xaa, 0x00, 0x00, 0x01));
    assert.equal(r2.atStartCode(), false);
});
