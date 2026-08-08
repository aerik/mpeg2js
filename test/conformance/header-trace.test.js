// M1 verification: our header parse must agree with ffprobe on every picture.
//
// This is a structural check, not a pixel check, and everything asserted here is
// bit-exact specified. There is no tolerance: if ffprobe says a stream has 357 frames in
// the order I B B P, so must we.
//
// The picture type sequence is the strongest signal available before any pixels are
// decoded. Getting it right means start code scanning, header layout, the legacy-field
// skip, extension dispatch and display reordering are all correct.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { openStream } from '../../src/source.js';
import { PICTURE_TYPE_NAME } from '../../src/constants.js';
import { ffprobePath, hasFfmpeg, runText } from '../../tools/ffmpeg-path.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const FIXTURES = path.resolve(HERE, '..', 'fixtures');

function fixture(name) {
    const p = path.join(FIXTURES, name);
    return fs.existsSync(p) && fs.statSync(p).size > 512 ? p : null;
}

/** Picture types in presentation order, as ffmpeg reports them after reordering. */
function ffprobePictureTypes(file) {
    const out = runText(ffprobePath(), [
        '-v', 'error',
        '-select_streams', 'v:0',
        '-show_entries', 'frame=pict_type',
        '-of', 'csv=p=0',
        file,
    ]);
    return out
        .split('\n')
        .map((l) => l.trim().replace(/,+$/, ''))
        .filter((l) => /^[IPB]$/.test(l));
}

function ffprobeStreamInfo(file) {
    const out = runText(ffprobePath(), [
        '-v', 'error',
        '-select_streams', 'v:0',
        '-show_entries', 'stream=width,height',
        '-of', 'default=noprint_wrappers=1:nokey=0',
        file,
    ]);
    const info = {};
    for (const line of out.split('\n')) {
        const [k, v] = line.trim().split('=');
        if (k) info[k] = v;
    }
    return info;
}

/** Our own picture types, in display order. */
function ourPictureTypes(file) {
    const data = new Uint8Array(fs.readFileSync(file));
    const { index } = openStream(data);
    return [...index.frames]
        .sort((a, b) => a.displayIndex - b.displayIndex)
        .map((f) => PICTURE_TYPE_NAME[f.codingType]);
}

// Program-stream and elementary-stream fixtures. Transport streams arrive with M7.
const STREAMS = [
    'gen-i-only.m2v',
    'gen-ip.m2v',
    'gen-ipb.m2v',
    'gen-long-p-chain.m2v',
    'gen-intra-vlc.m2v',
    'gen-alternate-scan.m2v',
    'gen-nonlinear-quant.m2v',
    'gen-high-quality.m2v',
    'gen-low-quality.m2v',
    'gen-crop.m2v',
    'gen-interlaced.m2v',
    'gen-program-stream.mpg',
    'matrixbench_mpeg2.lq1.mpg',
    'mm-short.mpg',
];

for (const name of STREAMS) {
    test(`header trace matches ffprobe: ${name}`, (t) => {
        const file = fixture(name);
        if (!file) return t.skip('fixture not built; run "npm run fixtures"');
        if (!hasFfmpeg()) return t.skip('ffprobe not available');

        const expected = ffprobePictureTypes(file);
        if (expected.length === 0) return t.skip('ffprobe reported no frames');

        const actual = ourPictureTypes(file);

        assert.equal(
            actual.length,
            expected.length,
            `frame count mismatch: ffprobe ${expected.length}, ours ${actual.length}`
        );

        // Compare the whole sequence, and on failure report the first divergence with
        // context rather than dumping hundreds of letters.
        const firstDiff = actual.findIndex((v, i) => v !== expected[i]);
        if (firstDiff >= 0) {
            const from = Math.max(0, firstDiff - 5);
            assert.fail(
                `picture type mismatch at display index ${firstDiff}\n` +
                `  ffprobe: ${expected.slice(from, firstDiff + 6).join(' ')}\n` +
                `  ours:    ${actual.slice(from, firstDiff + 6).join(' ')}`
            );
        }
    });
}

test('sequence dimensions match ffprobe on the real DICOM content', (t) => {
    if (!hasFfmpeg()) return t.skip('ffprobe not available');
    const real = fs.existsSync(FIXTURES)
        ? fs.readdirSync(FIXTURES).filter((f) => /^1\.2\.\d.*\.mpg$/.test(f))
        : [];
    if (real.length === 0) return t.skip('not extracted; run "npm run fixtures:dicom"');

    for (const name of real) {
        const file = path.join(FIXTURES, name);
        const info = ffprobeStreamInfo(file);
        const { index } = openStream(new Uint8Array(fs.readFileSync(file)));
        assert.equal(index.sequence.width, Number(info.width), `${name}: width`);
        assert.equal(index.sequence.height, Number(info.height), `${name}: height`);
    }
});

test('real DICOM content: frame count and display order match ffprobe exactly', (t) => {
    if (!hasFfmpeg()) return t.skip('ffprobe not available');
    const real = fs.existsSync(FIXTURES)
        ? fs.readdirSync(FIXTURES).filter((f) => /^1\.2\.\d.*\.mpg$/.test(f))
        : [];
    if (real.length === 0) return t.skip('not extracted; run "npm run fixtures:dicom"');

    for (const name of real) {
        const file = path.join(FIXTURES, name);
        const expected = ffprobePictureTypes(file);
        const actual = ourPictureTypes(file);
        assert.equal(actual.length, expected.length, `${name}: frame count`);
        assert.deepEqual(actual, expected, `${name}: picture types in display order`);
    }
});

test('display reordering actually reorders, and only B pictures move earlier', () => {
    const file = fixture('gen-ipb.m2v');
    if (!file) return;

    const data = new Uint8Array(fs.readFileSync(file));
    const { index } = openStream(data);

    // Every frame must get exactly one display slot.
    const slots = index.frames.map((f) => f.displayIndex).sort((a, b) => a - b);
    assert.deepEqual(
        slots,
        index.frames.map((_, i) => i),
        'display indices must be a permutation of 0..n-1'
    );

    // In a stream with B pictures, coded order and display order must actually differ,
    // otherwise the reorder logic is silently doing nothing.
    const differs = index.frames.some((f) => f.displayIndex !== f.frameIndex);
    assert.ok(differs, 'expected coded and display order to differ in an IPB stream');

    // A reference picture is never displayed before a reference that precedes it in coded
    // order: references keep their relative order, only B pictures overtake them.
    const references = index.frames.filter((f) => f.isReference);
    for (let i = 1; i < references.length; i++) {
        assert.ok(
            references[i].displayIndex > references[i - 1].displayIndex,
            'reference pictures must keep their relative order'
        );
    }
});

test('entry points are I frames and precede every frame that maps to them', () => {
    const file = fixture('gen-ipb.m2v');
    if (!file) return;

    const data = new Uint8Array(fs.readFileSync(file));
    const { index } = openStream(data);

    assert.ok(index.entryPoints.length > 0, 'expected at least one entry point');
    for (const entry of index.entryPoints) {
        const frame = index.frames[entry.frameIndex];
        assert.equal(PICTURE_TYPE_NAME[frame.codingType], 'I', 'entry points must be I frames');
    }
    for (const frame of index.frames) {
        assert.ok(
            frame.entryPoint <= frame.offset,
            'a frame must not sit before the entry point used to reach it'
        );
    }
});
