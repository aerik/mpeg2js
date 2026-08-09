// Main Profile at High Level: structural conformance, no ffmpeg required.
//
// This is DICOM PS3.5 8.2.6, transfer syntax 1.2.840.10008.1.2.4.101 (and the fragmentable
// 1.2.840.10008.1.2.4.101.1). 8.2.5 is the Main Level form the rest of the corpus covers.
//
// The coding tools are identical to Main Level, so nothing here re-tests the bitstream layer.
// What High Level actually changes is everything that scales with frame size: the macroblock
// address arithmetic, the frame pool and buffer geometry, the f_codes a wide picture needs,
// and the seek index over a stream where one GOP is several megabytes. Those are what is
// asserted.
//
// Pixel accuracy is checked separately by tools/compare.mjs against ffmpeg, which needs ffmpeg
// present. This file deliberately does not, so a regression fails an ordinary `npm test`.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { openStream } from '../../src/source.js';
import { Mpeg2Decoder, decodeToFrames } from '../../src/decoder.js';
import { Mpeg2Player } from '../../src/player.js';
import { LEVEL_HIGH, PROFILE_MAIN } from '../../src/constants.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const FIXTURES = path.resolve(HERE, '..', 'fixtures');

function fixture(name) {
    const p = path.join(FIXTURES, name);
    return fs.existsSync(p) && fs.statSync(p).size > 512 ? p : null;
}

const STREAMS = [
    { name: 'gen-hl-1080i.m2v', width: 1920, height: 1080, progressive: false },
    { name: 'gen-hl-1080p.m2v', width: 1920, height: 1080, progressive: true },
    { name: 'gen-hl-720p60.m2v', width: 1280, height: 720, progressive: true },
];

for (const spec of STREAMS) {
    test(`High Level decodes: ${spec.name}`, (t) => {
        const file = fixture(spec.name);
        if (!file) return t.skip('fixture not built; run "npm run fixtures"');

        const data = new Uint8Array(fs.readFileSync(file));
        const stream = openStream(data);
        const sequence = stream.index.sequence;

        assert.equal(sequence.profile, PROFILE_MAIN, 'profile');
        assert.equal(
            sequence.level,
            LEVEL_HIGH,
            `${spec.name} must actually be High Level, or it is not testing anything ` +
            `(ffmpeg needs -level 4 for that, and defaults to Main without it)`
        );
        assert.equal(sequence.width, spec.width, 'width');
        assert.equal(sequence.height, spec.height, 'height');
        assert.equal(sequence.progressiveSequence, spec.progressive, 'progressive_sequence');

        const errors = [];
        const { frames } = decodeToFrames(stream.video, { onError: (e) => errors.push(e.message) });

        assert.deepEqual([...new Set(errors)], [], `${spec.name}: decode errors`);
        assert.ok(frames.length > 0, 'expected frames');
        assert.equal(frames.length, stream.index.frameCount, 'frame count matches the index');

        // 1080 is not a macroblock multiple, so the coded frame is 1088 lines and the extra
        // eight have to be cropped for display. Getting that wrong at Main Level is invisible
        // because 480 and 576 both divide by 16.
        const expectedCodedHeight = Math.ceil(spec.height / 16) * 16;
        assert.equal(frames[0].codedHeight, expectedCodedHeight, 'coded height rounds up');
        assert.equal(frames[0].codedWidth, Math.ceil(spec.width / 16) * 16, 'coded width');
    });
}

test('High Level seeks to the same pixels as sequential decoding', (t) => {
    // Every frame, not a sample of them: a group mapped uniformly late still matches at its
    // own I picture and at any index a sparse probe skips. Cheap enough here because these
    // fixtures are one second each.
    let ran = 0;
    for (const spec of STREAMS) {
        const file = fixture(spec.name);
        if (!file) continue;
        ran++;

        const data = new Uint8Array(fs.readFileSync(file));
        const stream = openStream(data);
        const { frames } = decodeToFrames(stream.video);
        const width = stream.index.sequence.width;
        const height = stream.index.sequence.height;

        const player = new Mpeg2Player(null, { autoSize: false });
        const seekStream = openStream(data);
        player.video = seekStream.video;
        player.index = seekStream.index;
        player.sequence = seekStream.index.sequence;

        const errors = [];
        player.onError = (e) => errors.push(e.message);

        assert.equal(player.frameCount, frames.length, `${spec.name}: frame count`);

        // Descending, so every group is entered by a backward seek.
        const wrong = [];
        for (let index = player.frameCount - 1; index >= 0; index--) {
            const sought = player.getFrame(index);
            if (!sought) { wrong.push(`${index} (missing)`); continue; }
            const expected = frames[index];
            let differs = false;
            for (let y = 0; y < height && !differs; y += 7) {
                const a = sought.lumaOrigin + y * sought.lumaStride;
                const b = expected.lumaOrigin + y * expected.lumaStride;
                for (let x = 0; x < width; x += 7) {
                    if (sought.y[a + x] !== expected.y[b + x]) { differs = true; break; }
                }
            }
            if (differs) wrong.push(String(index));
        }

        assert.deepEqual(wrong.slice(0, 12), [], `${spec.name}: frames differ after a seek`);
        assert.deepEqual([...new Set(errors)], [], `${spec.name}: seeking produced errors`);
    }
    if (ran === 0) t.skip('no High Level fixtures built; run "npm run fixtures"');
});

test('a mid-stream resolution change rebuilds the frame pool', (t) => {
    // resolutionchange.mpg starts 1920x1080 High Level and switches to 1280x720 part way
    // through. Two things have to hold: the pool is rebuilt at the new size rather than
    // frames being decoded into buffers shaped for the old one, and the sequence is
    // re-validated so a stream cannot leave what this decoder supports without being noticed.
    //
    // It is NOT a pixel fixture. ffmpeg conforms its raw output to a single frame size, so a
    // whole-stream comparison against it compares different pictures to each other and means
    // nothing.
    const file = fixture('resolutionchange.mpg');
    if (!file) return t.skip('fixture not downloaded; run "npm run fixtures:fetch"');

    const data = new Uint8Array(fs.readFileSync(file));
    const { video } = openStream(data);

    const sizes = [];
    const announced = [];
    const errors = [];
    const decoder = new Mpeg2Decoder({
        onSequence: (s) => announced.push(`${s.width}x${s.height}`),
        onFrame: (f) => {
            const key = `${f.codedWidth}x${f.codedHeight}`;
            if (sizes[sizes.length - 1] !== key) sizes.push(key);
        },
        onError: (e) => errors.push(e.message),
    });
    decoder.decode(video);
    decoder.flush();

    assert.deepEqual([...new Set(errors)], [], 'a resolution change must not produce errors');
    assert.deepEqual(sizes, ['1920x1088', '1280x720'], 'both frame sizes must be emitted');
    assert.deepEqual(
        announced,
        ['1920x1080', '1280x720'],
        'each new frame size must be announced, or a renderer keeps drawing at the old one'
    );
});
