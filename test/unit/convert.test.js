import test from 'node:test';
import assert from 'node:assert/strict';
import { Frame } from '../../src/frame.js';
import { frameToRgba } from '../../src/render/convert.js';

/** Build a frame filled with one YUV triple. */
function solidFrame(y, cb, cr, mbWidth = 2, mbHeight = 2) {
    const frame = new Frame(mbWidth, mbHeight);
    frame.y.fill(y);
    frame.cb.fill(cb);
    frame.cr.fill(cr);
    return frame;
}

function firstPixel(frame, width, height) {
    const rgba = new Uint8ClampedArray(width * height * 4);
    frameToRgba(frame, rgba, width, height);
    return [rgba[0], rgba[1], rgba[2], rgba[3]];
}

test('studio black maps to full-range black', () => {
    // MPEG-2 luma is studio range: 16 is black, not 0. Without the expansion the output is
    // washed out, which looks entirely plausible until compared side by side.
    const [r, g, b, a] = firstPixel(solidFrame(16, 128, 128), 32, 32);
    assert.equal(r, 0);
    assert.equal(g, 0);
    assert.equal(b, 0);
    assert.equal(a, 255, 'alpha must be opaque');
});

test('studio white maps to full-range white', () => {
    const [r, g, b] = firstPixel(solidFrame(235, 128, 128), 32, 32);
    assert.equal(r, 255);
    assert.equal(g, 255);
    assert.equal(b, 255);
});

test('luma below and above the studio range clamps rather than wrapping', () => {
    // Values outside 16..235 are legal in a bitstream and must saturate, not wrap around.
    const low = firstPixel(solidFrame(0, 128, 128), 32, 32);
    assert.deepEqual(low.slice(0, 3), [0, 0, 0]);

    const high = firstPixel(solidFrame(255, 128, 128), 32, 32);
    assert.deepEqual(high.slice(0, 3), [255, 255, 255]);
});

test('neutral chroma produces a grey with equal channels', () => {
    for (const luma of [40, 80, 128, 200]) {
        const [r, g, b] = firstPixel(solidFrame(luma, 128, 128), 32, 32);
        assert.equal(r, g, `luma ${luma}: r and g must match`);
        assert.equal(g, b, `luma ${luma}: g and b must match`);
    }
});

test('chroma moves the expected channels in the expected directions', () => {
    const grey = firstPixel(solidFrame(128, 128, 128), 32, 32);

    // Cr above neutral pushes toward red and away from green.
    const red = firstPixel(solidFrame(128, 128, 200), 32, 32);
    assert.ok(red[0] > grey[0], 'Cr should raise red');
    assert.ok(red[1] < grey[1], 'Cr should lower green');

    // Cb above neutral pushes toward blue and away from green.
    const blue = firstPixel(solidFrame(128, 200, 128), 32, 32);
    assert.ok(blue[2] > grey[2], 'Cb should raise blue');
    assert.ok(blue[1] < grey[1], 'Cb should lower green');
});

test('every pixel of the requested area is written', () => {
    const width = 24;
    const height = 20;
    const frame = solidFrame(235, 128, 128);
    const rgba = new Uint8ClampedArray(width * height * 4).fill(7);
    frameToRgba(frame, rgba, width, height);

    for (let i = 0; i < width * height; i++) {
        assert.equal(rgba[i * 4 + 3], 255, `pixel ${i} alpha`);
        assert.equal(rgba[i * 4], 255, `pixel ${i} red`);
    }
});

test('chroma is upsampled across each 2x2 luma quad', () => {
    // One chroma sample serves four luma samples. Writing a distinctive luma ramp proves
    // the luma is read per pixel rather than shared along with the chroma.
    const frame = new Frame(2, 2);
    frame.cb.fill(128);
    frame.cr.fill(128);
    frame.y.fill(16);
    // Set one 2x2 quad of luma to white.
    for (let y = 0; y < 2; y++) {
        for (let x = 0; x < 2; x++) frame.y[frame.lumaOffset(x, y)] = 235;
    }

    const width = 8;
    const height = 8;
    const rgba = new Uint8ClampedArray(width * height * 4);
    frameToRgba(frame, rgba, width, height);

    const pixel = (x, y) => rgba[(y * width + x) * 4];
    assert.equal(pixel(0, 0), 255);
    assert.equal(pixel(1, 0), 255);
    assert.equal(pixel(0, 1), 255);
    assert.equal(pixel(1, 1), 255);
    assert.equal(pixel(2, 0), 0, 'neighbouring luma must not be affected');
});

test('an odd height still converts its final row', () => {
    // 4:2:0 processes rows in pairs, so an odd row count has a leftover that is easy to
    // skip entirely and leave as transparent black.
    const width = 16;
    const height = 15;
    const frame = solidFrame(235, 128, 128);
    const rgba = new Uint8ClampedArray(width * height * 4);
    frameToRgba(frame, rgba, width, height);

    const lastRow = (height - 1) * width;
    for (let x = 0; x < width; x++) {
        assert.equal(rgba[(lastRow + x) * 4 + 3], 255, `final row pixel ${x} alpha`);
        assert.equal(rgba[(lastRow + x) * 4], 255, `final row pixel ${x} red`);
    }
});
