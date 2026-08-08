import test from 'node:test';
import assert from 'node:assert/strict';
import {
    DEFAULT_INTRA_QUANTISER_MATRIX,
    DEFAULT_NON_INTRA_QUANTISER_MATRIX,
    NON_LINEAR_QUANTISER_SCALE,
    SCAN_ALTERNATE,
    SCAN_ZIGZAG,
    dezigzag,
    quantiserScale,
} from '../../src/tables.js';

function assertIsBijection(scan, name) {
    assert.equal(scan.length, 64, `${name}: must have 64 entries`);
    const seen = new Set(scan);
    assert.equal(seen.size, 64, `${name}: entries must be distinct`);
    for (let i = 0; i < 64; i++) {
        assert.ok(seen.has(i), `${name}: missing raster position ${i}`);
    }
}

test('both scan tables are bijections of 0..63', () => {
    // A transcription typo in a scan table shows up as a subtly wrong image rather than a
    // crash, so this is asserted structurally rather than trusted.
    assertIsBijection(SCAN_ZIGZAG, 'zigzag');
    assertIsBijection(SCAN_ALTERNATE, 'alternate');
});

test('both scans start at DC and end at the mismatch-control position', () => {
    assert.equal(SCAN_ZIGZAG[0], 0);
    assert.equal(SCAN_ALTERNATE[0], 0);
    // Mismatch control targets raster (7,7) = index 63. It is the last entry of both scans,
    // which is why "toggle the last coefficient" happens to work; the code states it in
    // raster terms so it stays correct regardless.
    assert.equal(SCAN_ZIGZAG[63], 63);
    assert.equal(SCAN_ALTERNATE[63], 63);
});

test('the two scans are genuinely different orders', () => {
    assert.notDeepEqual(Array.from(SCAN_ZIGZAG), Array.from(SCAN_ALTERNATE));
});

test('dezigzag places transmitted values at their raster positions', () => {
    // A matrix whose value equals its own scan index makes the mapping directly checkable.
    const transmitted = new Uint8Array(64);
    for (let i = 0; i < 64; i++) transmitted[i] = i;

    const raster = dezigzag(transmitted);
    for (let i = 0; i < 64; i++) {
        assert.equal(raster[SCAN_ZIGZAG[i]], i, `scan position ${i}`);
    }
});

test('dezigzag round-trips through the zigzag order', () => {
    const raster = dezigzag(DEFAULT_INTRA_QUANTISER_MATRIX);
    const backToZigzag = new Uint8Array(64);
    for (let i = 0; i < 64; i++) backToZigzag[i] = raster[SCAN_ZIGZAG[i]];
    assert.deepEqual(Array.from(backToZigzag), Array.from(DEFAULT_INTRA_QUANTISER_MATRIX));
});

test('the default intra matrix has the expected DC term and is non-uniform', () => {
    // The DC term is the first entry in zigzag order, and it maps to raster position 0.
    assert.equal(DEFAULT_INTRA_QUANTISER_MATRIX[0], 8);
    assert.equal(dezigzag(DEFAULT_INTRA_QUANTISER_MATRIX)[0], 8);
    // Non-uniform is what makes its scan order matter, unlike the non-intra matrix.
    const distinct = new Set(DEFAULT_INTRA_QUANTISER_MATRIX);
    assert.ok(distinct.size > 1, 'intra matrix must not be uniform');
});

test('the default non-intra matrix is uniform, so its scan order is irrelevant', () => {
    for (const v of DEFAULT_NON_INTRA_QUANTISER_MATRIX) assert.equal(v, 16);
    // Being uniform, de-zigzagging must be a no-op. This is why only the intra matrix can
    // be silently corrupted by using the wrong scan.
    assert.deepEqual(
        Array.from(dezigzag(DEFAULT_NON_INTRA_QUANTISER_MATRIX)),
        Array.from(DEFAULT_NON_INTRA_QUANTISER_MATRIX)
    );
});

test('linear quantiser scale is twice the code', () => {
    for (let code = 1; code <= 31; code++) {
        assert.equal(quantiserScale(code, 0), code * 2, `code ${code}`);
    }
    assert.equal(quantiserScale(31, 0), 62, 'linear range tops out at 62');
});

test('non-linear quantiser scale table has the expected shape', () => {
    // 31 usable entries; index 0 is unused because quantiser_scale_code 0 is not valid.
    assert.equal(NON_LINEAR_QUANTISER_SCALE.length, 32);
    assert.equal(quantiserScale(1, 1), 1);
    assert.equal(quantiserScale(31, 1), 112, 'non-linear range tops out at 112');

    // Strictly increasing across the usable range.
    for (let code = 2; code <= 31; code++) {
        assert.ok(
            quantiserScale(code, 1) > quantiserScale(code - 1, 1),
            `non-linear scale must increase at code ${code}`
        );
    }
});

test('linear and non-linear scales diverge, so q_scale_type actually matters', () => {
    let differences = 0;
    for (let code = 1; code <= 31; code++) {
        if (quantiserScale(code, 0) !== quantiserScale(code, 1)) differences++;
    }
    assert.ok(differences > 20, 'the two scale tables must differ across most of the range');
});
