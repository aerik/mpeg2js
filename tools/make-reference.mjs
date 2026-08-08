// make-reference.mjs - DEV-TIME ONLY.
//
// Produces ground-truth output for a fixture using ffmpeg, for the conformance tests to
// compare against.
//
// Two reference forms are produced:
//
//   1. framecrc  - a per-frame CRC32 plus plane sizes. Compact enough to keep around, and
//                  it catches pixel regressions AND frame-ordering regressions. This is
//                  the default because storing raw YUV for every fixture is wasteful.
//
//   2. raw yuv420p - full pixel data, on request. Needed when a test has to report *where*
//                  a mismatch is rather than just that one happened.
//
// Both are generated with "-idct simple". src/idct-reference.js is written to match that
// IDCT's integer arithmetic exactly, which is what lets the conformance tests assert hash
// equality instead of PSNR thresholds. Changing this flag invalidates that contract.
//
// Usage:
//   node tools/make-reference.mjs                      # framecrc for every fixture
//   node tools/make-reference.mjs --yuv <fixture>      # also write raw yuv420p
//   node tools/make-reference.mjs <fixture> [...]

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { ffmpegPath, run, runText } from './ffmpeg-path.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '..');
const FIXTURES = path.join(REPO, 'test', 'fixtures');
const REFERENCE = path.join(REPO, 'test', 'reference');

// The IDCT that src/idct-reference.js is matched against. Do not change casually.
export const REFERENCE_IDCT = 'simple';

const VIDEO_EXTS = new Set(['.mpg', '.m2v', '.vob', '.ts', '.bits', '.bs', '.mpeg']);

export function framecrcFor(fixture) {
    const ffmpeg = ffmpegPath();
    // -f framecrc writes one line per frame: stream, dts, pts, duration, size, CRC.
    return runText(ffmpeg, [
        '-v', 'error',
        '-idct', REFERENCE_IDCT,
        '-i', fixture,
        '-an',
        '-f', 'framecrc',
        '-',
    ]);
}

export function rawYuvFor(fixture) {
    const ffmpeg = ffmpegPath();
    return run(ffmpeg, [
        '-v', 'error',
        '-idct', REFERENCE_IDCT,
        '-i', fixture,
        '-an',
        '-f', 'rawvideo',
        '-pix_fmt', 'yuv420p',
        '-',
    ]);
}

function listFixtures() {
    if (!fs.existsSync(FIXTURES)) return [];
    return fs
        .readdirSync(FIXTURES)
        .filter((f) => VIDEO_EXTS.has(path.extname(f).toLowerCase()))
        .map((f) => path.join(FIXTURES, f))
        .sort();
}

function main() {
    const args = process.argv.slice(2);
    const wantYuv = args.includes('--yuv');
    const explicit = args.filter((a) => !a.startsWith('--'));
    const targets = explicit.length > 0 ? explicit : listFixtures();

    if (targets.length === 0) {
        console.error('No fixtures found. Run "npm run fixtures" first.');
        process.exit(1);
    }

    fs.mkdirSync(REFERENCE, { recursive: true });

    for (const fixture of targets) {
        const base = path.basename(fixture);
        try {
            const crc = framecrcFor(fixture);
            const crcFile = path.join(REFERENCE, `${base}.framecrc`);
            fs.writeFileSync(crcFile, crc);
            const frames = crc.split('\n').filter((l) => l && !l.startsWith('#')).length;
            console.log(`${base}: ${frames} frames -> ${path.basename(crcFile)}`);

            if (wantYuv) {
                const yuv = rawYuvFor(fixture);
                const yuvFile = path.join(REFERENCE, `${base}.yuv`);
                fs.writeFileSync(yuvFile, yuv);
                const mb = (yuv.length / 1048576).toFixed(1);
                console.log(`   raw yuv420p ${mb} MB -> ${path.basename(yuvFile)}`);
            }
        } catch (err) {
            console.error(`FAILED ${base}: ${err.message}`);
        }
    }

    console.log(`\nReference output in ${REFERENCE} (generated with -idct ${REFERENCE_IDCT})`);
}

// pathToFileURL, not string concatenation: on Windows a path is "D:\x" and the URL form is
// "file:///D:/x", so a hand-built "file://" prefix never matches and main() silently never runs.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
