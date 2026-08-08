// Guards the test corpus itself.
//
// A fixture whose name says "alternate scan" but whose bits do not set alternate_scan is
// worse than no fixture: it makes a green test board mean nothing. These tests assert that
// each fixture actually contains the coding tool it is named for, so corpus rot is caught
// rather than assumed away.
//
// All of this skips cleanly when fixtures have not been built, so a fresh clone can run
// "npm test" without ffmpeg installed.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { scan } from '../../tools/scan-stream.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const FIXTURES = path.resolve(HERE, '..', 'fixtures');

function fixture(name) {
    const p = path.join(FIXTURES, name);
    return fs.existsSync(p) && fs.statSync(p).size > 512 ? p : null;
}

function scanFixture(name) {
    const p = fixture(name);
    return p ? scan(fs.readFileSync(p)) : null;
}

function count(map, key) {
    return map.get(key) || 0;
}

// Elementary-stream fixtures can be scanned directly. Container fixtures (.mpg/.ts) would
// need demuxing first, which is the decoder's job, so they are only checked for presence.
const ELEMENTARY_EXPECTATIONS = [
    {
        name: 'gen-i-only.m2v',
        why: 'the M2 target: intra only, no motion compensation anywhere',
        check(r) {
            assert.ok(count(r.pictureType, 1) > 0, 'expected I pictures');
            assert.equal(count(r.pictureType, 2), 0, 'expected no P pictures');
            assert.equal(count(r.pictureType, 3), 0, 'expected no B pictures');
        },
    },
    {
        name: 'gen-ip.m2v',
        why: 'the M3 target: forward prediction, no reordering',
        check(r) {
            assert.ok(count(r.pictureType, 2) > 0, 'expected P pictures');
            assert.equal(count(r.pictureType, 3), 0, 'expected no B pictures');
        },
    },
    {
        name: 'gen-ipb.m2v',
        why: 'the M4 target: bidirectional prediction and display reordering',
        check(r) {
            assert.ok(count(r.pictureType, 3) > 0, 'expected B pictures');
        },
    },
    {
        name: 'gen-intra-vlc.m2v',
        why: 'selects DCT coefficient table B.15 for intra blocks',
        check(r) {
            assert.ok(count(r.intraVlcFormat, 1) > 0, 'expected intra_vlc_format=1');
        },
    },
    {
        name: 'gen-alternate-scan.m2v',
        why: 'replaces the zigzag coefficient scan',
        check(r) {
            assert.ok(count(r.alternateScan, 1) > 0, 'expected alternate_scan=1');
        },
    },
    {
        name: 'gen-nonlinear-quant.m2v',
        why: 'selects the non-linear quantiser scale table',
        check(r) {
            assert.ok(count(r.qScaleType, 1) > 0, 'expected q_scale_type=1');
        },
    },
    {
        name: 'gen-interlaced.m2v',
        why: 'field DCT and field MC inside frame pictures (not field pictures)',
        check(r) {
            assert.ok(count(r.framePredFrameDct, 0) > 0, 'expected frame_pred_frame_dct=0');
            assert.equal(
                count(r.pictureStructure, 1) + count(r.pictureStructure, 2),
                0,
                'ffmpeg cannot emit field pictures; if this fires, the corpus changed'
            );
        },
    },
    {
        name: 'gen-crop.m2v',
        why: 'dimensions that are not macroblock multiples, so output must be cropped',
        check(r) {
            assert.equal(r.sequence.width % 16 !== 0 || r.sequence.height % 16 !== 0, true);
        },
    },
];

for (const spec of ELEMENTARY_EXPECTATIONS) {
    test(`fixture ${spec.name} - ${spec.why}`, (t) => {
        const r = scanFixture(spec.name);
        if (!r) return t.skip('fixture not built; run "npm run fixtures"');
        assert.ok(r.sequence, 'no sequence header found');
        assert.ok(r.isMpeg2, 'expected MPEG-2 (sequence extension present), not MPEG-1');
        spec.check(r);
    });
}

test('mpeg2_field_encoding.ts is the field-picture fixture M6 depends on', (t) => {
    // ffmpeg cannot encode field pictures at any settings, so this downloaded stream is
    // the only thing standing between M6 and being unverifiable. Assert its contents so
    // that a silently-truncated or substituted download is caught here, not in M6.
    const p = fixture('mpeg2_field_encoding.ts');
    if (!p) return t.skip('fixture not downloaded; run "npm run fixtures:fetch"');

    // Scanning the transport stream directly is approximate, since start codes can straddle
    // TS packet boundaries. It is sufficient to prove field pictures are present.
    const r = scan(fs.readFileSync(p));
    const fieldPictures = count(r.pictureStructure, 1) + count(r.pictureStructure, 2);
    assert.ok(
        fieldPictures > 0,
        'expected field pictures (picture_structure 1 or 2); without them M6 cannot be verified'
    );
});

test('a 4:2:2 must-fail fixture is present', (t) => {
    // Out-of-scope input has to be rejected with a typed error rather than decoded into
    // garbage. That behaviour needs something to reject.
    const p = fixture('hhi_burst_422_short.bits') || fixture('test422.m2v');
    if (!p) return t.skip('no 4:2:2 fixture downloaded; run "npm run fixtures:fetch"');
    assert.ok(fs.statSync(p).size > 512);
});

test('real DICOM MPEG-2 content is available', (t) => {
    const real = fs.existsSync(FIXTURES)
        ? fs.readdirSync(FIXTURES).filter((f) => /^1\.2\.\d.*\.mpg$/.test(f))
        : [];
    if (real.length === 0) return t.skip('not extracted; run "npm run fixtures:dicom"');

    for (const name of real) {
        const r = scan(fs.readFileSync(path.join(FIXTURES, name)));
        assert.ok(r.sequence, `${name}: no sequence header`);
        assert.equal(r.sequence.chromaFormat, 1, `${name}: expected 4:2:0`);
        assert.equal(
            count(r.pictureStructure, 3),
            r.pictureCodingExtensions,
            `${name}: expected every picture to be a frame picture`
        );
    }
});
