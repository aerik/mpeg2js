// The worker's decoding protocol, driven directly.
//
// DecoderSession takes a `post` callback and knows nothing about Workers, so the whole
// protocol runs here in plain Node with no browser and no worker_threads shim. What is left
// in decoder.worker.js is the two lines that wire postMessage to it.
//
// The assertion that matters is the last one: a frame that has crossed the boundary and been
// rebuilt must be sample-for-sample identical to one decoded on this thread. Anything wrong
// in the geometry sent across, the plane offsets, or the copy shows up there and nowhere else,
// and it would show up in a browser as a picture with the chroma planes shifted or torn.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DecoderSession, frameFromMessage } from '../../src/worker/session.js';
import { openStream } from '../../src/source.js';
import { decodeToFrames } from '../../src/decoder.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const FIXTURES = path.resolve(HERE, '..', 'fixtures');

function fixture(name) {
    const p = path.join(FIXTURES, name);
    return fs.existsSync(p) && fs.statSync(p).size > 512 ? p : null;
}

/** Drive a session and collect everything it posts. */
function session() {
    const posted = [];
    const s = new DecoderSession((message, transfer) => posted.push({ message, transfer }));
    return { s, posted, of: (type) => posted.filter((p) => p.message.type === type) };
}

test('the worker session loads a stream and reports its shape', (t) => {
    const file = fixture('gen-ipb.m2v');
    if (!file) return t.skip('fixture not built; run "npm run fixtures"');

    const { s, of } = session();
    s.handle({ type: 'load', id: 1, data: fs.readFileSync(file).buffer });

    const loaded = of('loaded');
    assert.equal(loaded.length, 1);
    assert.equal(loaded[0].message.id, 1);
    assert.equal(loaded[0].message.info.width, 160);
    assert.equal(loaded[0].message.info.height, 112);
    assert.ok(loaded[0].message.info.frameCount > 0);
});

test('an unusable stream comes back as an error message, not a throw', () => {
    const { s, of } = session();
    // Plain text: no start codes, so the container cannot be identified.
    const junk = new TextEncoder().encode('this is not an MPEG-2 stream at all, not even close');
    s.handle({ type: 'load', id: 7, data: junk.buffer });

    const errors = of('error');
    assert.equal(errors.length, 1, 'expected exactly one error message');
    assert.equal(errors[0].message.id, 7);
    assert.equal(errors[0].message.name, 'UnsupportedStreamError');
    assert.equal(of('loaded').length, 0);
});

test('decoding before loading is reported rather than crashing the worker', () => {
    const { s, of } = session();
    s.handle({ type: 'decode', id: 2 });
    assert.equal(of('error').length, 1);
    assert.match(of('error')[0].message.message, /before load/);
});

test('frames sent across the boundary are identical to a local decode', (t) => {
    const file = fixture('gen-ipb.m2v');
    if (!file) return t.skip('fixture not built; run "npm run fixtures"');

    const bytes = fs.readFileSync(file);
    const expected = decodeToFrames(openStream(new Uint8Array(bytes)).video).frames;

    const { s, of } = session();
    s.handle({ type: 'load', id: 1, data: bytes.buffer.slice(0) });
    s.handle({ type: 'decode', id: 2 });

    const frames = of('frame');
    assert.equal(frames.length, expected.length, 'frame count');
    assert.equal(of('decoded')[0].message.frames, expected.length);

    for (let i = 0; i < frames.length; i++) {
        const { message, transfer } = frames[i];
        assert.deepEqual(transfer, [message.buffer], 'the frame buffer must be transferred');

        const got = frameFromMessage(message.frame, message.buffer);
        const want = expected[i];

        assert.equal(got.displayIndex, i, 'display index');
        assert.equal(got.lumaStride, want.lumaStride, 'luma stride');
        assert.equal(got.chromaStride, want.chromaStride, 'chroma stride');
        assert.equal(got.lumaOrigin, want.lumaOrigin, 'luma origin');
        assert.equal(got.chromaOrigin, want.chromaOrigin, 'chroma origin');

        // Compare the picture area rather than the whole plane, so the padding border does
        // not mask an offset error by being uniform.
        for (let y = 0; y < 112; y++) {
            const a = got.lumaOrigin + y * got.lumaStride;
            const b = want.lumaOrigin + y * want.lumaStride;
            for (let x = 0; x < 160; x++) {
                if (got.y[a + x] !== want.y[b + x]) {
                    assert.fail(`frame ${i}: luma differs at (${x}, ${y})`);
                }
            }
        }
        for (let y = 0; y < 56; y++) {
            const a = got.chromaOrigin + y * got.chromaStride;
            const b = want.chromaOrigin + y * want.chromaStride;
            for (let x = 0; x < 80; x++) {
                if (got.cb[a + x] !== want.cb[b + x]) assert.fail(`frame ${i}: cb differs at (${x}, ${y})`);
                if (got.cr[a + x] !== want.cr[b + x]) assert.fail(`frame ${i}: cr differs at (${x}, ${y})`);
            }
        }
    }
});

test('decoding from an entry point respects offset and limit', (t) => {
    const file = fixture('gen-ipb.m2v');
    if (!file) return t.skip('fixture not built; run "npm run fixtures"');

    const bytes = fs.readFileSync(file);
    const { index } = openStream(new Uint8Array(bytes));
    const entry = index.entryPoints[1];
    if (!entry) return t.skip('stream has only one entry point');

    const { s, of } = session();
    s.handle({ type: 'load', id: 1, data: bytes.buffer.slice(0) });
    s.handle({ type: 'decode', id: 2, offset: entry.offset, limit: 4, firstDisplayIndex: 100 });

    const frames = of('frame');
    // Five, not four: decode() ends with a flush that releases the reference frame it was
    // still holding, so a limited decode emits one extra. That frame is the next group's first
    // in display order, which is why the main-thread player caches it too rather than
    // discarding it.
    assert.equal(frames.length, 5, 'a limited decode emits limit + 1');
    assert.equal(frames[0].message.frame.displayIndex, 100, 'display index is caller-assigned');
    assert.equal(frames[4].message.frame.displayIndex, 104, 'indices count on from the first');
});

test('recycled buffers are reused instead of reallocated', (t) => {
    const file = fixture('gen-ipb.m2v');
    if (!file) return t.skip('fixture not built; run "npm run fixtures"');

    const bytes = fs.readFileSync(file);
    const { s, of } = session();
    s.handle({ type: 'load', id: 1, data: bytes.buffer.slice(0) });
    s.handle({ type: 'decode', id: 2, limit: 3 });

    const before = of('frame').length;
    const first = of('frame')[0].message.buffer;
    s.handle({ type: 'recycle', buffer: first });
    s.handle({ type: 'decode', id: 3, limit: 1 });

    // The NEXT frame emitted, not the last one: only one buffer was handed back, so the frames
    // after it still need fresh allocations.
    const reused = of('frame')[before].message.buffer;
    assert.equal(reused, first, 'the returned buffer should carry the next frame');
});

test('a buffer of the wrong size is dropped rather than pooled', (t) => {
    const file = fixture('gen-ipb.m2v');
    if (!file) return t.skip('fixture not built; run "npm run fixtures"');

    const bytes = fs.readFileSync(file);
    const { s, of } = session();
    s.handle({ type: 'load', id: 1, data: bytes.buffer.slice(0) });
    s.handle({ type: 'decode', id: 2, limit: 1 });

    const wrongSize = new ArrayBuffer(64);
    s.handle({ type: 'recycle', buffer: wrongSize });
    s.handle({ type: 'decode', id: 3, limit: 1 });

    const next = of('frame').slice(-1)[0].message.buffer;
    assert.notEqual(next, wrongSize, 'a mis-sized buffer must never be handed out as a frame');
    assert.equal(next.byteLength, of('frame')[0].message.buffer.byteLength);
});
