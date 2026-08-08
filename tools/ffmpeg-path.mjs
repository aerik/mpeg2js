// ffmpeg-path.mjs - DEV-TIME ONLY.
//
// Locates ffmpeg/ffprobe. These are fixture- and reference-building tools; the library
// itself has no dependency on them and never invokes them.
//
// Override with MPEG2JS_FFMPEG_DIR, otherwise PATH, otherwise known local installs.

import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const KNOWN_DIRS = [
    'D:\\Programs\\ffmpeg\\ffmpeg-5.1.2-full_build\\bin',
    'C:\\Program Files\\ffmpeg\\bin',
    '/usr/bin',
    '/usr/local/bin',
    '/opt/homebrew/bin',
];

const EXE = process.platform === 'win32' ? '.exe' : '';

function findIn(dir, name) {
    const p = path.join(dir, name + EXE);
    return fs.existsSync(p) ? p : null;
}

function onPath(name) {
    try {
        execFileSync(name, ['-version'], { stdio: 'ignore' });
        return name;
    } catch {
        return null;
    }
}

function locate(name) {
    const override = process.env.MPEG2JS_FFMPEG_DIR;
    if (override) {
        const p = findIn(override, name);
        if (p) return p;
        throw new Error(`MPEG2JS_FFMPEG_DIR is set to ${override} but ${name}${EXE} is not there`);
    }
    const viaPath = onPath(name);
    if (viaPath) return viaPath;
    for (const dir of KNOWN_DIRS) {
        const p = findIn(dir, name);
        if (p) return p;
    }
    return null;
}

let cachedFfmpeg;
let cachedFfprobe;

export function ffmpegPath({ required = true } = {}) {
    if (cachedFfmpeg === undefined) cachedFfmpeg = locate('ffmpeg');
    if (!cachedFfmpeg && required) throw new Error(missingMessage('ffmpeg'));
    return cachedFfmpeg;
}

export function ffprobePath({ required = true } = {}) {
    if (cachedFfprobe === undefined) cachedFfprobe = locate('ffprobe');
    if (!cachedFfprobe && required) throw new Error(missingMessage('ffprobe'));
    return cachedFfprobe;
}

export function hasFfmpeg() {
    return ffmpegPath({ required: false }) !== null && ffprobePath({ required: false }) !== null;
}

function missingMessage(name) {
    return (
        `${name} not found. It is needed only to build test fixtures and reference output, ` +
        'not to run the library. Install it, put it on PATH, or set MPEG2JS_FFMPEG_DIR to ' +
        'the directory containing it.'
    );
}

export function run(exe, args, opts = {}) {
    return execFileSync(exe, args, {
        encoding: 'buffer',
        maxBuffer: 1024 * 1024 * 1024,
        ...opts,
    });
}

export function runText(exe, args, opts = {}) {
    return execFileSync(exe, args, {
        encoding: 'utf8',
        maxBuffer: 64 * 1024 * 1024,
        ...opts,
    });
}
