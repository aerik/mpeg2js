// The distributable build.
//
// tools/verify-bundle.mjs is the thorough check: it decodes the whole corpus through dist/ and
// compares every pixel against the modules. It needs dist/ to have been built and the fixtures
// to be present, so it is a command rather than a test.
//
// This file is the part that must never be skipped. It builds the bundles into a temporary
// directory itself, so it runs on a clean checkout with no fixtures and no prior build, and it
// covers the failures that are specific to bundling rather than to decoding: a module dropped
// from the graph, an export lost in the transform, DOM code reaching the worker, or the
// library and the worker file disagreeing about the worker's name.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { buildLibrary, buildWorker, WORKER_FILENAME } from '../../tools/build.mjs';
import * as sourceApi from '../../src/index.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const FIXTURES = path.resolve(HERE, '..', 'fixtures');

/** Build into a temp directory and import the result, so nothing depends on dist/ existing. */
async function buildAndImport() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mpeg2js-bundle-'));
    const library = buildLibrary('test');
    const worker = buildWorker('test');
    // .mjs, because a bare .js outside a package would be loaded as CommonJS.
    const libraryFile = path.join(dir, 'mpeg2js.mjs');
    fs.writeFileSync(libraryFile, library.code);
    fs.writeFileSync(path.join(dir, WORKER_FILENAME), worker.code);
    const api = await import(pathToFileURL(libraryFile).href);
    return { dir, library, worker, api };
}

const built = await buildAndImport();

test('the bundle exports exactly what src/index.js exports', () => {
    const expected = Object.keys(sourceApi).sort();
    const actual = Object.keys(built.api).sort();
    assert.deepEqual(actual, expected, 'export list must match the module entry point');
    assert.ok(expected.length > 40, 'sanity: the entry point should export a lot of names');
});

test('the bundled namespace export survives the transform', () => {
    // `export * as constants` needs a different member form from every other export, and
    // getting it wrong produced a bundle that threw ReferenceError on load rather than one
    // that merely missed a name. Worth its own assertion.
    assert.equal(typeof built.api.constants, 'object');
    assert.equal(built.api.constants.CHROMA_420, 1);
});

test('the bundle is free of module syntax apart from its own export block', () => {
    assert.equal((built.library.code.match(/^\s*import\s/gm) ?? []).length, 0, 'no imports remain');
    assert.equal((built.library.code.match(/^export\s/gm) ?? []).length, 1, 'one export block');
    assert.ok(!/^\s*(import|export)\s/m.test(built.worker.code), 'the worker is a plain script');
});

test('the worker bundle carries no main-thread code', () => {
    // A worker has no DOM, so the renderers and the player must not be reachable from it.
    // Comments are stripped before looking, because "window" appears in prose in mc.js.
    for (const id of built.worker.ids) {
        assert.ok(!id.startsWith('render/'), `worker bundle must not contain ${id}`);
        assert.notEqual(id, 'player.js', 'worker bundle must not contain the player');
    }
    const executable = built.worker.code
        .replace(/\/\*[\s\S]*?\*\//g, ' ')
        .replace(/^\s*\/\/.*$/gm, ' ');
    const dom = executable.match(/\b(document|window|HTMLCanvasElement)\s*\.|\brequestAnimationFrame\s*\(/g);
    assert.equal(dom, null, `worker bundle uses the DOM: ${dom && [...new Set(dom)].join(', ')}`);
});

test('the library asks for the worker file the build actually writes', () => {
    // These are two separate files agreeing on a name by convention. If they stop agreeing the
    // failure is a worker that never loads, in a browser, on the path least likely to be
    // exercised before release.
    assert.ok(
        built.library.code.includes(`'./${WORKER_FILENAME}'`),
        `library should resolve './${WORKER_FILENAME}'`
    );
    assert.ok(
        !built.library.code.includes("'./decoder.worker.js'"),
        'the source specifier should have been rewritten to the distributed filename'
    );
});

test('the bundle decodes a stream to the same pixels as the modules', (t) => {
    const file = path.join(FIXTURES, 'gen-ipb.m2v');
    if (!fs.existsSync(file) || fs.statSync(file).size < 512) {
        return t.skip('fixture not built; tools/verify-bundle.mjs covers the whole corpus');
    }

    const data = new Uint8Array(fs.readFileSync(file));
    const expected = sourceApi.decodeToFrames(sourceApi.openStream(data).video).frames;
    const actual = built.api.decodeToFrames(built.api.openStream(data).video).frames;

    assert.equal(actual.length, expected.length, 'frame count');
    for (let i = 0; i < expected.length; i++) {
        assert.deepEqual(actual[i].y, expected[i].y, `frame ${i} luma`);
        assert.deepEqual(actual[i].cb, expected[i].cb, `frame ${i} cb`);
        assert.deepEqual(actual[i].cr, expected[i].cr, `frame ${i} cr`);
    }
});

test('the bundle rejects an unsupported stream with the same typed error', () => {
    const junk = new TextEncoder().encode('not an MPEG-2 stream, not even slightly');
    assert.throws(() => built.api.openStream(junk), built.api.UnsupportedStreamError);
    assert.throws(() => sourceApi.openStream(junk), sourceApi.UnsupportedStreamError);
});
