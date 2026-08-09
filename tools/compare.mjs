// compare.mjs - DEV-TIME ONLY.
//
// Decodes a stream with this library and compares the pixels against ffmpeg's output.
//
// Tolerances rather than equality, because ISO/IEC 13818-2 does not specify a bit-exact
// IDCT. The limits are tight enough that only transform variance fits inside them; anything
// larger is a real bug.
//
// The per-frame PSNR trend is the more informative output. A conforming IDCT difference
// gives a flat line. A bug in mismatch control, dequantisation rounding or chroma vector
// rounding gives a line that declines across a predicted chain, and that slope is visible
// here long before any single frame breaches a threshold.
//
// Usage:
//   node tools/compare.mjs <fixture> [--frames N] [--verbose]

import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { openStream } from '../src/index.js';
import { decodeToFrames } from '../src/decoder.js';
import { ffmpegPath, run } from './ffmpeg-path.mjs';

/**
 * Decode a fixture with ffmpeg into planar yuv420p.
 *
 * -vsync 0 is load-bearing, not tidiness. Without it ffmpeg conforms its output to a
 * constant frame rate, which DUPLICATES any picture carrying repeat_first_field. The
 * reference then holds more frames than the stream codes, every comparison after the first
 * repeat is off by one, and the result reads as a decoder that is correct for two frames and
 * then catastrophically wrong. Only interlaced conformance streams tend to set the flag, so
 * this stays invisible until exactly the content that is hardest to debug.
 */
export function referenceYuv(file, frames) {
    const args = ['-v', 'error', '-vsync', '0', '-i', file, '-an'];
    if (frames) args.push('-frames:v', String(frames));
    args.push('-f', 'rawvideo', '-pix_fmt', 'yuv420p', '-');
    return run(ffmpegPath(), args);
}

/**
 * Compare one decoded frame against the matching reference frame.
 * Returns per-plane statistics plus a combined PSNR.
 */
export function compareFrame(frame, reference, offset, width, height) {
    const planes = [
        { name: 'Y', data: frame.y, stride: frame.lumaStride, origin: frame.lumaOrigin, w: width, h: height },
        { name: 'Cb', data: frame.cb, stride: frame.chromaStride, origin: frame.chromaOrigin, w: width >> 1, h: height >> 1 },
        { name: 'Cr', data: frame.cr, stride: frame.chromaStride, origin: frame.chromaOrigin, w: width >> 1, h: height >> 1 },
    ];

    let at = offset;
    let maxError = 0;
    let sumAbs = 0;
    let sumSquared = 0;
    let count = 0;
    const perPlane = [];

    for (const plane of planes) {
        let planeMax = 0;
        let planeSumAbs = 0;
        for (let y = 0; y < plane.h; y++) {
            const row = plane.origin + y * plane.stride;
            for (let x = 0; x < plane.w; x++) {
                const error = plane.data[row + x] - reference[at++];
                const magnitude = error < 0 ? -error : error;
                if (magnitude > planeMax) planeMax = magnitude;
                planeSumAbs += magnitude;
                sumSquared += error * error;
            }
        }
        const planeCount = plane.w * plane.h;
        perPlane.push({
            name: plane.name,
            maxError: planeMax,
            meanAbsError: planeSumAbs / planeCount,
        });
        if (planeMax > maxError) maxError = planeMax;
        sumAbs += planeSumAbs;
        count += planeCount;
    }

    const mse = sumSquared / count;
    return {
        maxError,
        meanAbsError: sumAbs / count,
        mse,
        psnr: mse === 0 ? Infinity : 10 * Math.log10((255 * 255) / mse),
        perPlane,
        bytesConsumed: at - offset,
    };
}

/** Least-squares slope of PSNR against frame index, in dB per frame. */
export function psnrSlope(values) {
    const finite = values.filter((v) => Number.isFinite(v));
    const n = finite.length;
    if (n < 3) return 0;
    let sumX = 0, sumY = 0, sumXY = 0, sumXX = 0;
    for (let i = 0; i < n; i++) {
        sumX += i;
        sumY += finite[i];
        sumXY += i * finite[i];
        sumXX += i * i;
    }
    const denominator = n * sumXX - sumX * sumX;
    return denominator === 0 ? 0 : (n * sumXY - sumX * sumY) / denominator;
}

export function compareStream(file, options = {}) {
    const data = new Uint8Array(fs.readFileSync(file));
    const stream = openStream(data, { index: false });

    const { frames, stats, sequence } = decodeToFrames(stream.video, {
        limit: options.frames ?? Infinity,
        strict: options.strict ?? false,
    });

    const width = sequence.width;
    const height = sequence.height;
    const frameBytes = width * height + 2 * ((width >> 1) * (height >> 1));

    const reference = referenceYuv(file, options.frames);
    const referenceFrames = Math.floor(reference.length / frameBytes);

    const results = [];
    const compareCount = Math.min(frames.length, referenceFrames);
    for (let i = 0; i < compareCount; i++) {
        results.push(compareFrame(frames[i], reference, i * frameBytes, width, height));
    }

    return {
        width,
        height,
        decodedFrames: frames.length,
        referenceFrames,
        compared: compareCount,
        results,
        stats,
        slope: psnrSlope(results.map((r) => r.psnr)),
    };
}

function main() {
    const args = process.argv.slice(2);
    const files = [];
    let frames;
    let verbose = false;
    for (let i = 0; i < args.length; i++) {
        if (args[i] === '--frames') frames = Number(args[++i]);
        else if (args[i] === '--verbose') verbose = true;
        else files.push(args[i]);
    }
    if (files.length === 0) {
        console.error('Usage: node tools/compare.mjs <fixture> [--frames N] [--verbose]');
        process.exit(1);
    }

    for (const file of files) {
        console.log(`\n=== ${path.basename(file)}`);
        try {
            const report = compareStream(file, { frames });
            console.log(`  ${report.width}x${report.height}`);
            console.log(`  decoded ${report.decodedFrames}, reference ${report.referenceFrames}, compared ${report.compared}`);
            if (report.stats.errors.length) {
                console.log(`  decode errors: ${report.stats.errors.length}`);
                for (const e of report.stats.errors.slice(0, 3)) {
                    console.log(`     @${e.offset}: ${e.message}`);
                }
            }
            if (report.compared === 0) {
                console.log('  nothing to compare');
                continue;
            }

            const maxError = Math.max(...report.results.map((r) => r.maxError));
            const meanAbs = report.results.reduce((a, r) => a + r.meanAbsError, 0) / report.compared;
            const psnrs = report.results.map((r) => r.psnr).filter(Number.isFinite);
            const worstPsnr = psnrs.length ? Math.min(...psnrs) : Infinity;
            const exact = report.results.filter((r) => r.maxError === 0).length;

            console.log(`  max abs error   ${maxError}`);
            console.log(`  mean abs error  ${meanAbs.toFixed(4)}`);
            console.log(`  worst PSNR      ${worstPsnr === Infinity ? 'exact' : worstPsnr.toFixed(2) + ' dB'}`);
            console.log(`  PSNR slope      ${report.slope.toFixed(5)} dB/frame`);
            console.log(`  exact frames    ${exact}/${report.compared}`);

            if (verbose) {
                for (const [i, r] of report.results.entries()) {
                    console.log(
                        `   frame ${String(i).padStart(4)}  max ${String(r.maxError).padStart(3)}  ` +
                        `mean ${r.meanAbsError.toFixed(3)}  psnr ${r.psnr === Infinity ? 'exact' : r.psnr.toFixed(2)}`
                    );
                }
            }
        } catch (err) {
            console.error(`  FAILED: ${err.name}: ${err.message}`);
            process.exitCode = 1;
        }
    }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
