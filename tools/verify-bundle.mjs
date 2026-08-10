// verify-bundle.mjs - DEV-TIME ONLY.
//
// Proves that dist/ decodes identically to src/, by running the whole fixture corpus through
// both and comparing a hash of every decoded plane.
//
// A bundler is a source transform, and a source transform that is 99% right produces a library
// that decodes almost everything correctly. That failure mode is far worse than a build error:
// it would surface as one wrong stream in a customer's hands. Pixels are the only check that
// actually covers it, which is why this compares output rather than inspecting the bundle and
// declaring it plausible.
//
// The structural checks below are the cheap complement: they catch the things that would break
// a browser but not Node, such as a worker bundle that reached DOM code, or a worker filename
// that no longer matches what the library asks for.
//
// Usage: node tools/verify-bundle.mjs

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '..');
const DIST = path.join(REPO, 'dist');
const FIXTURES = path.join(REPO, 'test', 'fixtures');

const LIBRARY = path.join(DIST, 'mpeg2js.js');
const WORKER = path.join(DIST, 'mpeg2js.worker.js');

function fail(message) {
    console.error(`FAIL  ${message}`);
    process.exitCode = 1;
}

function ok(message) {
    console.log(`ok    ${message}`);
}

/** Decode one stream and hash every plane of every frame. */
function digest(openStream, decodeToFrames, file) {
    try {
        const data = new Uint8Array(fs.readFileSync(file));
        const { frames } = decodeToFrames(openStream(data).video);
        const hash = crypto.createHash('sha256');
        for (const frame of frames) {
            hash.update(frame.y);
            hash.update(frame.cb);
            hash.update(frame.cr);
        }
        return `${frames.length}:${hash.digest('hex')}`;
    } catch (error) {
        // Typed rejections are part of the behaviour being compared: a bundle that decoded a
        // 4:2:2 stream into garbage instead of refusing it would otherwise pass unnoticed.
        return `${error.name}: ${error.message}`;
    }
}

async function main() {
    for (const file of [LIBRARY, WORKER]) {
        if (!fs.existsSync(file)) {
            console.error(`${path.basename(file)} is missing. Run: npm run build`);
            process.exit(1);
        }
    }

    const libraryCode = fs.readFileSync(LIBRARY, 'utf8');
    const workerCode = fs.readFileSync(WORKER, 'utf8');

    // --- structural -------------------------------------------------------------------------

    // Nothing may remain that expects a module loader. The final export block is the one
    // legitimate `export`, and it is the last thing in the file.
    const strayImports = libraryCode.match(/^\s*import\s.*$/gm) ?? [];
    if (strayImports.length > 0) fail(`library still has imports: ${strayImports[0].trim()}`);
    else ok('library has no imports left');

    const exportBlocks = libraryCode.match(/^export\s/gm) ?? [];
    if (exportBlocks.length !== 1) fail(`library should have exactly one export block, has ${exportBlocks.length}`);
    else ok('library has a single export block');

    if (/^\s*(import|export)\s/m.test(workerCode)) fail('worker bundle is not a standalone script');
    else ok('worker bundle is a standalone script');

    // The worker runs where there is no DOM. Reachability should already prevent this.
    //
    // Comments are stripped first and only real uses are matched, because the plain English
    // word "window" appears throughout mc.js describing the motion compensation read window.
    // A checker that flags prose is a checker people learn to ignore.
    const executable = workerCode.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/^\s*\/\/.*$/gm, ' ');
    const dom = executable.match(/\b(document|window|HTMLCanvasElement)\s*\.|\brequestAnimationFrame\s*\(/g) ?? [];
    if (dom.length > 0) fail(`worker bundle uses the DOM: ${[...new Set(dom)].join(', ')}`);
    else ok('worker bundle is free of DOM use');

    // The library has to be able to find the worker beside it.
    if (!libraryCode.includes(`'./${path.basename(WORKER)}'`)) {
        fail(`library does not reference ./${path.basename(WORKER)}`);
    } else ok(`library resolves ./${path.basename(WORKER)} as its worker`);

    // --- behaviour --------------------------------------------------------------------------

    const fromSrc = await import(pathToFileURL(path.join(REPO, 'src', 'index.js')).href);
    const fromDist = await import(pathToFileURL(LIBRARY).href);

    const srcNames = Object.keys(fromSrc).sort();
    const distNames = Object.keys(fromDist).sort();
    const missing = srcNames.filter((n) => !distNames.includes(n));
    const extra = distNames.filter((n) => !srcNames.includes(n));
    if (missing.length || extra.length) {
        fail(`export list differs. missing: [${missing}] unexpected: [${extra}]`);
    } else {
        ok(`exports match src/index.js (${srcNames.length} names)`);
    }

    if (!fs.existsSync(FIXTURES)) {
        console.error('\nno fixtures built, so pixels were not compared. Run: npm run fixtures');
        process.exitCode = 1;
        return;
    }

    const files = fs
        .readdirSync(FIXTURES)
        .filter((f) => !f.endsWith('.md') && !f.startsWith('.'))
        .filter((f) => fs.statSync(path.join(FIXTURES, f)).size > 512)
        .sort();

    if (files.length === 0) {
        console.error('\nno fixtures built, so pixels were not compared. Run: npm run fixtures');
        process.exitCode = 1;
        return;
    }

    let differing = 0;
    for (const name of files) {
        const file = path.join(FIXTURES, name);
        const a = digest(fromSrc.openStream, fromSrc.decodeToFrames, file);
        const b = digest(fromDist.openStream, fromDist.decodeToFrames, file);
        if (a !== b) {
            differing++;
            console.error(`FAIL  ${name}\n        src:  ${a}\n        dist: ${b}`);
        }
    }

    if (differing > 0) {
        fail(`${differing} of ${files.length} streams decode differently through the bundle`);
    } else {
        ok(`all ${files.length} streams decode identically through the bundle`);
    }

    console.log(process.exitCode ? '\nbundle verification FAILED' : '\nbundle verified');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
