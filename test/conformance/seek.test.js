// Random access by frame index must give the same pixels as sequential decoding.
//
// The whole point of the seek path is that it is invisible: frame 42 reached by jumping to
// an entry point and decoding forward must be bit-identical to frame 42 reached by decoding
// from the start. If those diverge, an exported frame differs from the one the user saw
// during playback, which is exactly the sort of bug that surfaces only in a customer's
// screenshot.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { openStream } from '../../src/source.js';
import { decodeToFrames } from '../../src/decoder.js';
import { Mpeg2Player } from '../../src/player.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const FIXTURES = path.resolve(HERE, '..', 'fixtures');

function fixture(name) {
    const p = path.join(FIXTURES, name);
    return fs.existsSync(p) && fs.statSync(p).size > 512 ? p : null;
}

/** Compare the cropped picture area of two frames, ignoring the padding border. */
function framesMatch(a, b, width, height) {
    for (let y = 0; y < height; y++) {
        const rowA = a.lumaOrigin + y * a.lumaStride;
        const rowB = b.lumaOrigin + y * b.lumaStride;
        for (let x = 0; x < width; x++) {
            if (a.y[rowA + x] !== b.y[rowB + x]) return `luma at (${x}, ${y})`;
        }
    }
    const cw = width >> 1;
    const ch = height >> 1;
    for (let y = 0; y < ch; y++) {
        const rowA = a.chromaOrigin + y * a.chromaStride;
        const rowB = b.chromaOrigin + y * b.chromaStride;
        for (let x = 0; x < cw; x++) {
            if (a.cb[rowA + x] !== b.cb[rowB + x]) return `cb at (${x}, ${y})`;
            if (a.cr[rowA + x] !== b.cr[rowB + x]) return `cr at (${x}, ${y})`;
        }
    }
    return null;
}

/** A player without a canvas: getFrame() works headless, renderFrame() needs a DOM. */
function headlessPlayer(file) {
    const player = new Mpeg2Player(null, { autoSize: false });
    const data = new Uint8Array(fs.readFileSync(file));
    const stream = openStream(data);
    player.video = stream.video;
    player.index = stream.index;
    player.sequence = stream.index.sequence;
    return player;
}

const STREAMS = ['gen-ipb.m2v', 'gen-ip.m2v', 'gen-i-only.m2v'];

for (const name of STREAMS) {
    test(`seeking matches sequential decoding: ${name}`, (t) => {
        const file = fixture(name);
        if (!file) return t.skip('fixture not built; run "npm run fixtures"');

        const data = new Uint8Array(fs.readFileSync(file));
        const stream = openStream(data);
        const { frames } = decodeToFrames(stream.video);

        const player = headlessPlayer(file);
        assert.equal(player.frameCount, frames.length, 'frame count');

        // Sample across the stream rather than every frame: each miss forces a group
        // decode, and the interesting cases are group boundaries and backward jumps.
        const probes = [0, 1, 2, 7, 13, 25, 26, 40, frames.length - 1].filter(
            (i) => i < frames.length
        );

        for (const index of probes) {
            const sought = player.getFrame(index);
            assert.ok(sought, `frame ${index} should be reachable`);
            const mismatch = framesMatch(sought, frames[index], player.width, player.height);
            assert.equal(mismatch, null, `frame ${index} differs from sequential decode: ${mismatch}`);
        }
    });
}

test('random and reverse access order gives the same frames', (t) => {
    const file = fixture('gen-ipb.m2v');
    if (!file) return t.skip('fixture not built; run "npm run fixtures"');

    const data = new Uint8Array(fs.readFileSync(file));
    const { frames } = decodeToFrames(openStream(data).video);
    const player = headlessPlayer(file);

    // Backwards, which defeats any forward-only decode cursor.
    for (let index = Math.min(30, frames.length - 1); index >= 0; index -= 3) {
        const sought = player.getFrame(index);
        const mismatch = framesMatch(sought, frames[index], player.width, player.height);
        assert.equal(mismatch, null, `frame ${index} differs after a backward seek: ${mismatch}`);
    }
});

test('frame indices outside the stream return null rather than throwing', (t) => {
    const file = fixture('gen-ip.m2v');
    if (!file) return t.skip('fixture not built; run "npm run fixtures"');

    const player = headlessPlayer(file);
    assert.equal(player.getFrame(-1), null);
    assert.equal(player.getFrame(player.frameCount), null);
    assert.ok(player.getFrame(player.frameCount - 1), 'the last frame must be reachable');
});

test('real DICOM content is seekable across its whole length', (t) => {
    const real = fs.existsSync(FIXTURES)
        ? fs.readdirSync(FIXTURES).filter((f) => /^1\.2\.\d.*\.mpg$/.test(f))
        : [];
    if (real.length === 0) return t.skip('not extracted; run "npm run fixtures:dicom"');

    const file = path.join(FIXTURES, real[0]);
    const player = headlessPlayer(file);
    assert.ok(player.frameCount > 100, 'expected a long clip');

    // Jumping around a 357 frame clip exercises entry point selection properly.
    for (const index of [0, 5, 100, 356, 200, 17, player.frameCount - 1]) {
        if (index >= player.frameCount) continue;
        const frame = player.getFrame(index);
        assert.ok(frame, `frame ${index} should be reachable`);
        assert.equal(frame.y.length > 0, true);
    }
});
