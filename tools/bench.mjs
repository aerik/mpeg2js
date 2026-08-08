// bench.mjs - DEV-TIME ONLY.
//
// Measures decode throughput, and separately the cost of colour conversion, because with
// no GPU in this pass both sit on the same critical path.
//
// Usage: node tools/bench.mjs [fixture ...]

import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { openStream } from '../src/source.js';
import { Mpeg2Decoder } from '../src/decoder.js';
import { frameToRgba } from '../src/render/convert.js';

function benchmark(file) {
    const data = new Uint8Array(fs.readFileSync(file));
    const stream = openStream(data, { index: false });
    const video = stream.video;

    // Warm up, so the measurement is of steady-state rather than first-run compilation.
    let warmFrames = 0;
    new Mpeg2Decoder({ onFrame: () => warmFrames++ }).decode(video, { limit: 20 });

    let frames = 0;
    let sequence = null;
    let lastFrame = null;

    const start = process.hrtime.bigint();
    const decoder = new Mpeg2Decoder({
        onSequence: (s) => {
            sequence = s;
        },
        onFrame: (frame) => {
            frames++;
            lastFrame = frame;
        },
    });
    decoder.decode(video);
    const decodeNs = Number(process.hrtime.bigint() - start);

    if (!sequence || frames === 0) return null;

    const width = sequence.width;
    const height = sequence.height;

    // Colour conversion, measured on its own over the same frame repeatedly so the cost is
    // separable from decoding.
    const rgba = new Uint8ClampedArray(width * height * 4);
    const conversions = Math.max(30, Math.min(300, frames));
    const convertStart = process.hrtime.bigint();
    for (let i = 0; i < conversions; i++) frameToRgba(lastFrame, rgba, width, height);
    const convertNs = Number(process.hrtime.bigint() - convertStart);

    const decodeMsPerFrame = decodeNs / 1e6 / frames;
    const convertMsPerFrame = convertNs / 1e6 / conversions;
    const totalMsPerFrame = decodeMsPerFrame + convertMsPerFrame;

    return {
        width,
        height,
        frames,
        sourceFps: sequence.frameRate,
        decodeMsPerFrame,
        convertMsPerFrame,
        totalMsPerFrame,
        decodeFps: 1000 / decodeMsPerFrame,
        totalFps: 1000 / totalMsPerFrame,
    };
}

function main() {
    const files = process.argv.slice(2);
    if (files.length === 0) {
        console.error('Usage: node tools/bench.mjs <fixture> [...]');
        process.exit(1);
    }

    for (const file of files) {
        try {
            const r = benchmark(file);
            if (!r) {
                console.log(`${path.basename(file)}: nothing decoded`);
                continue;
            }
            const realtime = r.totalFps / r.sourceFps;
            console.log(`\n${path.basename(file)}  ${r.width}x${r.height}  ${r.frames} frames`);
            console.log(`  decode          ${r.decodeMsPerFrame.toFixed(2)} ms/frame  (${r.decodeFps.toFixed(0)} fps)`);
            console.log(`  YUV to RGBA     ${r.convertMsPerFrame.toFixed(2)} ms/frame`);
            console.log(`  decode + convert ${r.totalMsPerFrame.toFixed(2)} ms/frame  (${r.totalFps.toFixed(0)} fps)`);
            console.log(`  source rate     ${r.sourceFps.toFixed(2)} fps`);
            console.log(`  headroom        ${realtime.toFixed(1)}x real time`);
        } catch (err) {
            console.error(`${path.basename(file)}: ${err.name}: ${err.message}`);
        }
    }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
