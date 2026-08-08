import test from 'node:test';
import assert from 'node:assert/strict';
import { BitReader } from '../../src/bitreader.js';
import {
    MB_INTRA,
    MB_MOTION_BACKWARD,
    MB_MOTION_FORWARD,
    MB_PATTERN,
    MB_QUANT,
    VLC_CODED_BLOCK_PATTERN,
    VLC_DCT_COEFF_TABLE0,
    VLC_DCT_COEFF_TABLE0_FIRST,
    VLC_DCT_COEFF_TABLE1,
    VLC_DCT_DC_SIZE_CHROMINANCE,
    VLC_DCT_DC_SIZE_LUMINANCE,
    VLC_DMVECTOR,
    VLC_END_OF_BLOCK,
    VLC_ESCAPE,
    VLC_INVALID,
    VLC_MACROBLOCK_ADDRESS_INCREMENT,
    VLC_MACROBLOCK_ESCAPE,
    VLC_MACROBLOCK_TYPE_B,
    VLC_MACROBLOCK_TYPE_I,
    VLC_MACROBLOCK_TYPE_P,
    VLC_MOTION_CODE,
    vlcLevel,
    vlcRun,
} from '../../src/vlc.js';

const ALL_TABLES = [
    VLC_MACROBLOCK_ADDRESS_INCREMENT,
    VLC_MACROBLOCK_TYPE_I,
    VLC_MACROBLOCK_TYPE_P,
    VLC_MACROBLOCK_TYPE_B,
    VLC_CODED_BLOCK_PATTERN,
    VLC_MOTION_CODE,
    VLC_DMVECTOR,
    VLC_DCT_DC_SIZE_LUMINANCE,
    VLC_DCT_DC_SIZE_CHROMINANCE,
    VLC_DCT_COEFF_TABLE0,
    VLC_DCT_COEFF_TABLE0_FIRST,
    VLC_DCT_COEFF_TABLE1,
];

/** Put a code at the front of a buffer, padded so the reader can always peek ahead. */
function readerForCode(bits, trailing = '1010101010101010101010101010') {
    const padded = (bits + trailing).slice(0, Math.max(32, bits.length + 8));
    const bytes = [];
    for (let i = 0; i < padded.length; i += 8) {
        bytes.push(parseInt(padded.slice(i, i + 8).padEnd(8, '0'), 2));
    }
    bytes.push(0, 0, 0, 0);
    return new BitReader(new Uint8Array(bytes));
}

for (const table of ALL_TABLES) {
    test(`${table.name}: codes are prefix-free`, () => {
        // If one code is a prefix of another the table is ambiguous and decoding is
        // undefined. This catches most transcription slips on its own.
        const codes = table.entries.map(([c]) => c.replace(/\s+/g, ''));
        const sorted = [...codes].sort();
        for (let i = 1; i < sorted.length; i++) {
            assert.ok(
                !sorted[i].startsWith(sorted[i - 1]),
                `${sorted[i - 1]} is a prefix of ${sorted[i]}`
            );
        }
        assert.equal(new Set(codes).size, codes.length, 'duplicate code strings');
    });

    test(`${table.name}: Kraft sum does not exceed 1`, () => {
        // A prefix code cannot use more than the whole code space. Exceeding 1 means an
        // entry has the wrong length or a duplicate slot. (Sums below 1 are legitimate:
        // these tables leave some code space unassigned.)
        let sum = 0;
        for (const [code] of table.entries) sum += 2 ** -code.replace(/\s+/g, '').length;
        assert.ok(sum <= 1 + 1e-12, `Kraft sum ${sum} exceeds 1`);
    });

    test(`${table.name}: every code round-trips and consumes its exact length`, () => {
        // The strongest structural check available without a bitstream: decode each code
        // in isolation and confirm both the payload and the number of bits consumed.
        for (const [code, expected] of table.entries) {
            const bits = code.replace(/\s+/g, '');
            const reader = readerForCode(bits);
            const value = table.decode(reader);
            assert.equal(value, expected, `${table.name}: code ${bits}`);
            assert.equal(
                reader.bitPosition,
                bits.length,
                `${table.name}: code ${bits} consumed the wrong number of bits`
            );
        }
    });
}

test('an unassigned code returns VLC_INVALID rather than a wrong answer', () => {
    // Silently returning a plausible payload for an unassigned code would turn a stream
    // error into corrupt pixels, so it must be reported.
    //
    // A long run of zero bits is unassigned in most tables, but NOT in dmvector or the two
    // DC size tables, which legitimately assign very short all-zero codes ('0' and '00').
    // Those are listed separately rather than skipped, so the distinction is asserted
    // rather than assumed.
    const zeroRunIsUnassigned = ALL_TABLES.filter(
        (t) =>
            t !== VLC_DMVECTOR &&
            t !== VLC_DCT_DC_SIZE_LUMINANCE &&
            t !== VLC_DCT_DC_SIZE_CHROMINANCE
    );

    for (const table of zeroRunIsUnassigned) {
        const reader = new BitReader(new Uint8Array(8));
        assert.equal(table.decode(reader), VLC_INVALID, table.name);
    }

    // The three exceptions decode a legitimate short code from all-zero input.
    for (const [table, expectedValue, expectedBits] of [
        [VLC_DMVECTOR, 0, 1],
        [VLC_DCT_DC_SIZE_LUMINANCE, 1, 2],
        [VLC_DCT_DC_SIZE_CHROMINANCE, 0, 2],
    ]) {
        const reader = new BitReader(new Uint8Array(8));
        assert.equal(table.decode(reader), expectedValue, table.name);
        assert.equal(reader.bitPosition, expectedBits, `${table.name} code length`);
    }
});

test('macroblock_address_increment covers 1..33 plus escape', () => {
    const seen = new Set();
    for (const [, value] of VLC_MACROBLOCK_ADDRESS_INCREMENT.entries) seen.add(value);
    for (let i = 1; i <= 33; i++) assert.ok(seen.has(i), `missing increment ${i}`);
    assert.ok(seen.has(VLC_MACROBLOCK_ESCAPE), 'missing escape code');
    assert.equal(seen.size, 34);
});

test('macroblock_type flags decode as expected', () => {
    const decode = (table, bits) => table.decode(readerForCode(bits));

    assert.equal(decode(VLC_MACROBLOCK_TYPE_I, '1'), MB_INTRA);
    assert.equal(decode(VLC_MACROBLOCK_TYPE_I, '01'), MB_QUANT | MB_INTRA);

    assert.equal(decode(VLC_MACROBLOCK_TYPE_P, '1'), MB_MOTION_FORWARD | MB_PATTERN);
    assert.equal(decode(VLC_MACROBLOCK_TYPE_P, '01'), MB_PATTERN);
    assert.equal(decode(VLC_MACROBLOCK_TYPE_P, '001'), MB_MOTION_FORWARD);
    assert.equal(decode(VLC_MACROBLOCK_TYPE_P, '00011'), MB_INTRA);

    // Interpolated (bidirectional) prediction sets both direction flags.
    assert.equal(
        decode(VLC_MACROBLOCK_TYPE_B, '10'),
        MB_MOTION_FORWARD | MB_MOTION_BACKWARD
    );
    assert.equal(decode(VLC_MACROBLOCK_TYPE_B, '0010'), MB_MOTION_FORWARD);
    assert.equal(decode(VLC_MACROBLOCK_TYPE_B, '010'), MB_MOTION_BACKWARD);
    assert.equal(decode(VLC_MACROBLOCK_TYPE_B, '00011'), MB_INTRA);
});

test('coded_block_pattern covers every value 0..63', () => {
    const seen = new Set(VLC_CODED_BLOCK_PATTERN.entries.map(([, v]) => v));
    for (let i = 0; i <= 63; i++) assert.ok(seen.has(i), `missing cbp ${i}`);
    assert.equal(seen.size, 64);
});

test('motion_code covers -16..16', () => {
    const seen = new Set(VLC_MOTION_CODE.entries.map(([, v]) => v));
    for (let i = -16; i <= 16; i++) assert.ok(seen.has(i), `missing motion_code ${i}`);
    assert.equal(seen.size, 33);
});

test('DC size tables extend to 11, which MPEG-1 tables do not', () => {
    // The entries above 8 only appear when intra_dc_precision is greater than zero. An
    // MPEG-1 table passes every 8-bit test and then desynchronises on such a stream.
    for (const table of [VLC_DCT_DC_SIZE_LUMINANCE, VLC_DCT_DC_SIZE_CHROMINANCE]) {
        const seen = new Set(table.entries.map(([, v]) => v));
        for (let i = 0; i <= 11; i++) assert.ok(seen.has(i), `${table.name}: missing size ${i}`);
    }
});

test('table 0: end of block and run/level share the leading 1 bit', () => {
    const eob = VLC_DCT_COEFF_TABLE0.decode(readerForCode('10'));
    assert.equal(eob, VLC_END_OF_BLOCK);

    const one = VLC_DCT_COEFF_TABLE0.decode(readerForCode('11'));
    assert.equal(vlcRun(one), 0);
    assert.equal(vlcLevel(one), 1);
});

test('table 0 first-coefficient variant reads a bare 1 as run 0 level 1', () => {
    // For the first coefficient of a non-intra block there is no end-of-block ambiguity,
    // because such a block would simply not be coded. So '1' means run 0 level 1 outright
    // and the next bit is the sign, not part of the code.
    const reader = readerForCode('1');
    const value = VLC_DCT_COEFF_TABLE0_FIRST.decode(reader);
    assert.equal(vlcRun(value), 0);
    assert.equal(vlcLevel(value), 1);
    assert.equal(reader.bitPosition, 1, 'must consume exactly one bit');

    // And the same table must NOT contain an end-of-block code.
    const hasEob = VLC_DCT_COEFF_TABLE0_FIRST.entries.some(([, v]) => v === VLC_END_OF_BLOCK);
    assert.equal(hasEob, false);
});

test('both coefficient tables use the same 6-bit escape code', () => {
    assert.equal(VLC_DCT_COEFF_TABLE0.decode(readerForCode('000001')), VLC_ESCAPE);
    assert.equal(VLC_DCT_COEFF_TABLE1.decode(readerForCode('000001')), VLC_ESCAPE);
    assert.equal(VLC_DCT_COEFF_TABLE0_FIRST.decode(readerForCode('000001')), VLC_ESCAPE);
});

test('table 1 has a distinct end-of-block code from table 0', () => {
    assert.equal(VLC_DCT_COEFF_TABLE1.decode(readerForCode('0110')), VLC_END_OF_BLOCK);
    // Table 1 assigns the short '10' to run 0 level 1 instead of end of block.
    const value = VLC_DCT_COEFF_TABLE1.decode(readerForCode('10'));
    assert.equal(vlcRun(value), 0);
    assert.equal(vlcLevel(value), 1);
});

test('coefficient tables carry the same run/level population', () => {
    // B.14 and B.15 assign different codes to the same set of (run, level) pairs. If one
    // table is missing a pair, that pair silently escapes-codes instead, which is legal but
    // means a transcription error went unnoticed.
    const pairs = (table) =>
        new Set(
            table.entries
                .filter(([, v]) => v >= 0)
                .map(([, v]) => `${vlcRun(v)}/${vlcLevel(v)}`)
        );

    const t0 = pairs(VLC_DCT_COEFF_TABLE0);
    const t1 = pairs(VLC_DCT_COEFF_TABLE1);
    assert.deepEqual([...t0].sort(), [...t1].sort(), 'table 0 and table 1 must cover the same pairs');
});

test('coefficient run and level stay within their coded ranges', () => {
    for (const table of [VLC_DCT_COEFF_TABLE0, VLC_DCT_COEFF_TABLE1]) {
        for (const [code, value] of table.entries) {
            if (value < 0) continue;
            assert.ok(vlcRun(value) <= 63, `${table.name} ${code}: run out of range`);
            assert.ok(vlcLevel(value) >= 1 && vlcLevel(value) <= 40, `${table.name} ${code}: level out of range`);
        }
    }
});

test('decoding leaves the reader positioned for the next symbol', () => {
    // Two codes back to back, then a sentinel. Proves the decoder consumes exactly the
    // code and no more, which is what keeps a slice in sync.
    const reader = readerForCode('011' + '0100', '');
    const first = VLC_DCT_COEFF_TABLE0.decode(reader);
    assert.equal(vlcRun(first), 1);
    assert.equal(vlcLevel(first), 1);
    const second = VLC_DCT_COEFF_TABLE0.decode(reader);
    assert.equal(vlcRun(second), 0);
    assert.equal(vlcLevel(second), 2);
    assert.equal(reader.bitPosition, 7);
});
