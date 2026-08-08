// trace.mjs - DEV-TIME ONLY.
//
// Prints what the decoder's own parser sees: container, sequence configuration, and one
// line per coded picture. This is the artefact M1 is verified against, since it can be
// compared directly with `ffprobe -show_frames`.
//
// Usage:
//   node tools/trace.mjs <file> [--frames N] [--json]

import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { openStream } from '../src/source.js';
import { CHROMA_FORMAT_NAME, PICTURE_STRUCTURE_NAME, PICTURE_TYPE_NAME } from '../src/constants.js';

function summarise(file, opts) {
    const data = new Uint8Array(fs.readFileSync(file));
    const stream = openStream(data, { validate: !opts.noValidate });
    const { index } = stream;
    const s = index.sequence;

    if (opts.json) {
        console.log(
            JSON.stringify(
                {
                    file: path.basename(file),
                    container: stream.container,
                    width: s.width,
                    height: s.height,
                    frameRate: s.frameRate,
                    chromaFormat: s.chromaFormat,
                    profile: s.profileName,
                    level: s.levelName,
                    progressiveSequence: s.progressiveSequence,
                    pictureCount: index.pictureCount,
                    frameCount: index.frameCount,
                    pictures: index.pictures.map((p) => ({
                        index: p.index,
                        offset: p.offset,
                        type: PICTURE_TYPE_NAME[p.codingType],
                        temporalReference: p.temporalReference,
                        structure: p.pictureStructure,
                        frameIndex: p.frameIndex,
                    })),
                    frames: index.frames.map((f) => ({
                        frameIndex: f.frameIndex,
                        displayIndex: f.displayIndex,
                        type: PICTURE_TYPE_NAME[f.codingType],
                        fields: f.pictures.length,
                    })),
                },
                null,
                2
            )
        );
        return;
    }

    console.log(`=== ${path.basename(file)}`);
    console.log(`container            ${stream.container} (${stream.containerConfidence} confidence)`);
    if (stream.demuxStats) {
        console.log(`demux                ${JSON.stringify(stream.demuxStats)}`);
    }
    console.log(`size                 ${s.width}x${s.height}`);
    console.log(`frame rate           ${s.frameRate.toFixed(3)} fps (code ${s.frameRateCode})`);
    console.log(`profile / level      ${s.profileName} @ ${s.levelName}`);
    console.log(`chroma               ${CHROMA_FORMAT_NAME[s.chromaFormat]}`);
    console.log(`progressive_sequence ${s.progressiveSequence ? 1 : 0}`);
    console.log(`bitrate              ${(s.bitrate / 1000).toFixed(0)} kbps`);
    console.log(`aspect ratio         ${s.aspectRatio ? s.aspectRatio.name : 'unknown'}`);
    console.log(`sequence headers     ${index.sequenceHeaders.length}`);
    console.log(`GOPs                 ${index.gops.length}`);
    console.log(`coded pictures       ${index.pictureCount}`);
    console.log(`display frames       ${index.frameCount}`);
    console.log(`entry points         ${index.entryPoints.length}`);
    console.log(`sequence_end_code    ${index.hasSequenceEnd ? 'yes' : 'no'}`);

    if (index.warnings.length) {
        console.log(`warnings             ${index.warnings.length}`);
        for (const w of index.warnings.slice(0, 5)) {
            console.log(`   @${w.offset}: ${w.message}`);
        }
    }

    const limit = opts.frames ?? 12;
    if (limit > 0) {
        console.log(`\n  coded#  offset      type  temp_ref  structure     frame#  display#`);
        for (const p of index.pictures.slice(0, limit)) {
            const frame = index.frames[p.frameIndex];
            console.log(
                `  ${String(p.index).padStart(6)}  ${String(p.offset).padStart(9)}  ` +
                `${PICTURE_TYPE_NAME[p.codingType].padEnd(4)}  ` +
                `${String(p.temporalReference).padStart(8)}  ` +
                `${PICTURE_STRUCTURE_NAME[p.pictureStructure].padEnd(12)}  ` +
                `${String(p.frameIndex).padStart(6)}  ` +
                `${String(frame ? frame.displayIndex : -1).padStart(8)}`
            );
        }
        if (index.pictureCount > limit) {
            console.log(`  ... ${index.pictureCount - limit} more (use --frames N)`);
        }
    }

    // Coded order vs display order, which is the thing most likely to be subtly wrong.
    const codedTypes = index.frames.slice(0, 16).map((f) => PICTURE_TYPE_NAME[f.codingType]);
    const displayOrder = [...index.frames]
        .slice(0, 16)
        .sort((a, b) => a.displayIndex - b.displayIndex)
        .map((f) => PICTURE_TYPE_NAME[f.codingType]);
    console.log(`\ncoded order    ${codedTypes.join(' ')}`);
    console.log(`display order  ${displayOrder.join(' ')}`);
}

function main() {
    const args = process.argv.slice(2);
    const files = [];
    const opts = { json: false, noValidate: false, frames: undefined };

    // Walk the arguments so that the value of "--frames N" is consumed as an option rather
    // than falling through and being treated as a file name.
    for (let i = 0; i < args.length; i++) {
        const arg = args[i];
        if (arg === '--json') opts.json = true;
        else if (arg === '--no-validate') opts.noValidate = true;
        else if (arg.startsWith('--frames=')) opts.frames = Number(arg.slice('--frames='.length));
        else if (arg === '--frames') opts.frames = Number(args[++i]);
        else if (arg.startsWith('--')) {
            console.error(`Unknown option: ${arg}`);
            process.exit(1);
        } else files.push(arg);
    }

    if (files.length === 0) {
        console.error('Usage: node tools/trace.mjs <file> [--frames N] [--json] [--no-validate]');
        process.exit(1);
    }

    for (const file of files) {
        try {
            summarise(file, opts);
        } catch (err) {
            console.error(`FAILED ${path.basename(file)}: ${err.name}: ${err.message}`);
            process.exitCode = 1;
        }
    }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
