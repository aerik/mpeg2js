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
import { Mpeg2Decoder, decodeToFrames } from '../../src/decoder.js';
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

const STREAMS = [
    'gen-ipb.m2v',
    'gen-ip.m2v',
    'gen-i-only.m2v',
    'gen-closed-gop.m2v',
    'gen-closed-gop-leading-b.m2v',
];

/** Cheap per-frame identity, so a whole stream can be walked without comparing every byte. */
function frameSignature(frame, width, height) {
    let hash = 0x811c9dc5;
    for (let y = 0; y < height; y += 3) {
        const row = frame.lumaOrigin + y * frame.lumaStride;
        for (let x = 0; x < width; x += 3) {
            hash ^= frame.y[row + x];
            hash = Math.imul(hash, 0x01000193);
        }
    }
    return hash >>> 0;
}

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

test('every frame of a stream is reachable by seek and identical to sequential', (t) => {
    // The probe-a-few-indices tests above missed a whole class of fault: a group whose
    // frames were all mapped two positions late still matched at the group's I picture and
    // at any index the probes happened to skip. Walking every frame is what catches an
    // off-by-N in the mapping, and it costs little on these fixtures.
    let ran = 0;
    for (const name of STREAMS) {
        const file = fixture(name);
        if (!file) continue;
        ran++;

        const data = new Uint8Array(fs.readFileSync(file));
        const stream = openStream(data);
        const { frames } = decodeToFrames(stream.video);
        const width = stream.index.sequence.width;
        const height = stream.index.sequence.height;
        const expected = frames.map((f) => frameSignature(f, width, height));

        const player = headlessPlayer(file);
        assert.equal(player.frameCount, expected.length, `${name}: frame count`);

        // Descending, so every group is entered by a backward seek rather than by the
        // decoder simply running on from where it already was.
        const wrong = [];
        for (let index = player.frameCount - 1; index >= 0; index--) {
            const frame = player.getFrame(index);
            if (!frame) { wrong.push(`${index} (missing)`); continue; }
            if (frameSignature(frame, width, height) !== expected[index]) wrong.push(String(index));
        }

        assert.deepEqual(
            wrong.slice(0, 12),
            [],
            `${name}: ${wrong.length} of ${player.frameCount} frames differ from sequential decode`
        );
    }
    if (ran === 0) t.skip('no fixtures built; run "npm run fixtures"');
});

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

test('closed_gop does not license emitting a group\'s leading B pictures', (t) => {
    // The trap this pins down.
    //
    // closed_gop=1 says a group's leading B pictures do not predict across the group
    // boundary, so they can be decoded from that group alone. It does NOT say they belong
    // to that group: they still DISPLAY before its I picture. Entering here by seeking and
    // then emitting them hands back two frames that belong to the previous group and shifts
    // every frame after it.
    //
    // Nothing about that looks like a fault. No error is raised, every emitted frame is
    // correctly decoded, and the count is right. Only the mapping is wrong, and only from
    // the second group onward.
    //
    // The fixture is encoded open and has closed_gop patched on afterwards, because ffmpeg
    // will not produce this shape: its own +cgop moves the B pictures after the I picture in
    // display order, so no leading B pictures survive to test with.
    const file = fixture('gen-closed-gop-leading-b.m2v');
    if (!file) return t.skip('fixture not built; run "npm run fixtures"');

    const data = new Uint8Array(fs.readFileSync(file));
    const { video, index } = openStream(data);

    const closed = index.gops.filter((g) => g.closedGop).length;
    assert.equal(closed, index.gops.length, 'every group in this fixture must be closed');

    const entry = index.entryPoints[1];
    assert.ok(entry, 'expected an interior entry point to seek to');

    let emitted = 0;
    const errors = [];
    const decoder = new Mpeg2Decoder({
        onFrame: () => { emitted++; },
        onError: (error) => errors.push(error.message),
    });
    decoder.decode(video.subarray(entry.offset), { limit: 12 });

    // Dropped cleanly, not decoded, and not errored. Treating closed_gop as permission to
    // decode them gives errors instead here, because this fixture's leading B pictures do
    // still use forward prediction; on a stream whose closed groups are truthful they
    // decode silently and corrupt the frame mapping instead. Both are wrong, so assert the
    // behaviour that is right in either case: they are skipped.
    assert.deepEqual(errors, [], 'leading B pictures must be dropped, not decoded');
    assert.ok(
        decoder.stats.skippedPictures >= 2,
        `expected the leading B pictures to be skipped, got ${decoder.stats.skippedPictures}`
    );
    assert.ok(emitted > 0, 'the rest of the group must still decode');
});

test('seeking through a whole stream reports no decode errors', (t) => {
    // Pixel equality alone does not catch this class of fault, and this file used to pass
    // every other test here while raising 1426 errors on a single 357 frame clip.
    //
    // The leading B pictures of an open group display before that group's I picture but are
    // coded after it. Entering the group by seeking leaves them without their forward
    // reference, and they must be dropped. When instead they threw, every one of their
    // slices threw as well, yet a thrown picture emits nothing exactly as a dropped one
    // does, so output order and pixels stayed perfect and only the error callback knew.
    //
    // Assert on the errors, not just the samples.
    const candidates = ['gen-ipb.m2v', 'mm-short.mpg', 't.mpg'];
    const real = fs.existsSync(FIXTURES)
        ? fs.readdirSync(FIXTURES).filter((f) => /^1\.2\.\d.*\.mpg$/.test(f))
        : [];
    if (real.length > 0) candidates.push(real[0]);

    let ran = 0;
    for (const name of candidates) {
        const file = fixture(name);
        if (!file) continue;
        ran++;

        const player = headlessPlayer(file);
        const errors = [];
        player.onError = (error) => errors.push(error.message);

        for (let index = 0; index < player.frameCount; index++) {
            assert.ok(player.getFrame(index), `${name}: frame ${index} should be reachable`);
        }

        assert.deepEqual(
            [...new Set(errors)],
            [],
            `${name}: seeking produced ${errors.length} decode errors`
        );
    }
    if (ran === 0) t.skip('no fixtures built; run "npm run fixtures"');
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
