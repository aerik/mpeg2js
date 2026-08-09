// gen-fixtures.mjs - DEV-TIME ONLY.
//
// Synthesises small MPEG-2 streams with ffmpeg, each isolating one coding tool.
//
// Public sample streams are realistic but muddled: they exercise many tools at once, so a
// failure does not say which tool broke. These generated streams are the opposite - tiny,
// and varying one thing at a time - which is what makes a regression legible.
//
// Note what is NOT here. ffmpeg's MPEG-2 encoder cannot emit field pictures, dual-prime
// motion, or concealment motion vectors, so those cannot be generated at any settings and
// must be downloaded instead (tools/fetch-samples.mjs).
//
// Usage:
//   node tools/gen-fixtures.mjs           # generate all missing
//   node tools/gen-fixtures.mjs --force   # regenerate everything
//   node tools/gen-fixtures.mjs --list

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { ffmpegPath, run } from './ffmpeg-path.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '..');
const FIXTURES = path.join(REPO, 'test', 'fixtures');

// Small on purpose. A 160x112 frame is 70 macroblocks, so a decode mismatch can be printed
// and eyeballed in full. Deliberately not a multiple of 16 vertically in one case, to
// exercise cropping.
const SMALL = '160x112';

// A synthetic source with real motion and real detail. testsrc2 has moving elements, sharp
// edges and colour, which keeps coefficients non-trivial. Without motion, P/B macroblocks
// would all be skips and the motion path would go untested.
function source(seconds = 2, size = SMALL, rate = 25) {
    return ['-f', 'lavfi', '-i', `testsrc2=size=${size}:rate=${rate}:duration=${seconds}`];
}

const BASE = ['-c:v', 'mpeg2video', '-an'];

const FIXTURES_SPEC = [
    {
        name: 'gen-i-only.m2v',
        covers: 'intra only. The M2 target: no motion compensation involved at all.',
        args: [...source(), ...BASE, '-g', '1', '-bf', '0'],
    },
    {
        name: 'gen-ip.m2v',
        covers: 'I and P only. The M3 target: forward motion compensation, no reordering.',
        args: [...source(), ...BASE, '-g', '12', '-bf', '0'],
    },
    {
        name: 'gen-ipb.m2v',
        covers: 'I, P and B. The M4 target: bidirectional prediction and display reordering.',
        args: [...source(), ...BASE, '-g', '12', '-bf', '2'],
    },
    {
        name: 'gen-closed-gop.m2v',
        covers:
            'closed_gop=1 on EVERY group, not just the first. ffmpeg leaves interior ' +
            'groups open by default, so without this flag the whole corpus only ever ' +
            'exercises closed_gop on group zero, and the flag is read but never acted on ' +
            'anywhere it matters. Seeking is what this catches: the leading B pictures of ' +
            'a closed group are decodable from that group alone, yet they still DISPLAY ' +
            'before its I picture, so emitting them shifts every frame after a seek.',
        // ffmpeg refuses +cgop unless scene change detection is disabled ("closed gop with
        // scene change detection are not supported yet"), hence the scene threshold.
        args: [
            ...source(), ...BASE,
            '-g', '12', '-bf', '2', '-flags', '+cgop', '-sc_threshold', '1000000000',
        ],
    },
    {
        name: 'gen-closed-gop-leading-b.m2v',
        covers:
            'closed_gop=1 on a group that still opens with B pictures displaying BEFORE ' +
            'its I picture. Real encoders emit this; ffmpeg cannot, so the flag is patched ' +
            'in after encoding. Seeking is what it catches: those B pictures belong to the ' +
            'previous group, and emitting them shifts every frame after the seek by two ' +
            'while raising no error and decoding no wrong pixels.',
        args: [...source(), ...BASE, '-g', '12', '-bf', '2'],
        patch: setClosedGopOnEveryGroup,
    },
    {
        name: 'gen-long-p-chain.m2v',
        covers:
            'One I frame then a long P chain. The drift test: mismatch-control, dequant ' +
            'rounding and MC rounding bugs accumulate here and show up as declining PSNR.',
        args: [...source(12), ...BASE, '-g', '300', '-bf', '0'],
    },
    {
        name: 'gen-intra-vlc.m2v',
        covers: 'intra_vlc_format=1, selecting DCT coefficient table B.15 for intra blocks.',
        args: [...source(), ...BASE, '-g', '6', '-bf', '0', '-intra_vlc', '1'],
    },
    {
        name: 'gen-alternate-scan.m2v',
        covers: 'alternate_scan=1, replacing the zigzag coefficient scan.',
        args: [...source(), ...BASE, '-g', '6', '-bf', '0', '-alternate_scan', '1'],
    },
    {
        name: 'gen-nonlinear-quant.m2v',
        covers: 'q_scale_type=1, the non-linear quantiser scale table.',
        // ffmpeg refuses non_linear_quant unless qmax <= 28 ("non linear quant only
        // supports qmax <= 28 currently"), so qmax is pinned rather than left at default.
        args: [...source(), ...BASE, '-g', '6', '-bf', '0', '-non_linear_quant', '1', '-qmax', '28'],
    },
    {
        name: 'gen-high-quality.m2v',
        covers:
            'Very low quantiser. Produces large coefficients, exercising escape coding and ' +
            'the saturation clamps.',
        args: [...source(), ...BASE, '-g', '6', '-bf', '0', '-q:v', '1'],
    },
    {
        name: 'gen-low-quality.m2v',
        covers: 'Very high quantiser. Mostly DC-only blocks and many skipped macroblocks.',
        args: [...source(), ...BASE, '-g', '6', '-bf', '2', '-q:v', '31'],
    },
    {
        name: 'gen-crop.m2v',
        covers:
            'Dimensions that are not macroblock multiples (140x100), so decoded planes are ' +
            'padded and must be cropped for display.',
        args: [...source(2, '140x100'), ...BASE, '-g', '6', '-bf', '0'],
    },
    {
        name: 'gen-interlaced.m2v',
        covers:
            'Interlaced FRAME pictures: field DCT and field motion compensation within frame ' +
            'pictures. NOT field pictures - ffmpeg cannot emit those.',
        args: [...source(), ...BASE, '-g', '12', '-bf', '0', '-flags', '+ildct+ilme', '-top', '1'],
    },
    // High Level, for DICOM PS3.5 8.2.6 (transfer syntax 1.2.840.10008.1.2.4.101). The coding
    // tools are the same as Main Level, so what these actually cover is everything that scales
    // with frame size: slice_vertical_position beyond one byte, the larger f_codes a wide
    // picture needs, pool and buffer sizing, and the seek index over an HD stream. They are
    // kept to one second each because they are two orders of magnitude larger per frame than
    // the rest of the corpus.
    //
    // -level 4 is what puts High in profile_and_level_indication; without it ffmpeg leaves the
    // field at Main and the fixture silently stops testing the thing it exists for.
    {
        name: 'gen-hl-1080i.m2v',
        covers:
            'MP@HL 1920x1080 interlaced at 29.97, the format DICOM 8.2.6 lists first. ' +
            'Interlaced FRAME pictures, not field pictures, which ffmpeg still cannot emit.',
        args: [
            ...source(1, '1920x1080', '30000/1001'), ...BASE,
            '-b:v', '20M', '-g', '12', '-bf', '2', '-profile:v', '4', '-level', '4',
            '-flags', '+ildct+ilme', '-top', '1',
        ],
    },
    {
        name: 'gen-hl-1080p.m2v',
        covers: 'MP@HL 1920x1080 progressive at 25, the other 1080 form DICOM 8.2.6 allows.',
        args: [
            ...source(1, '1920x1080', 25), ...BASE,
            '-b:v', '20M', '-g', '12', '-bf', '2', '-profile:v', '4', '-level', '4',
        ],
    },
    {
        name: 'gen-hl-720p60.m2v',
        covers:
            'MP@HL 1280x720 at 60, the highest frame rate DICOM 8.2.6 permits. Shorter GOPs ' +
            'at this rate, so it also gives the seek index more entry points per second.',
        args: [
            ...source(1, '1280x720', 60), ...BASE,
            '-b:v', '20M', '-g', '12', '-bf', '2', '-profile:v', '4', '-level', '4',
        ],
    },
    {
        name: 'gen-program-stream.mpg',
        covers: 'Program Stream container (pack/PES) wrapping the same video.',
        args: [...source(), ...BASE, '-g', '12', '-bf', '2', '-f', 'vob'],
    },
    {
        name: 'gen-transport-stream.ts',
        covers: 'Transport Stream container (188-byte packets, PAT/PMT).',
        args: [...source(), ...BASE, '-g', '12', '-bf', '2', '-f', 'mpegts'],
    },
];

// A failed ffmpeg run leaves a zero-byte output behind. Treating that as "present" would
// silently poison every later run with an empty fixture, so anything implausibly small is
// considered absent and regenerated.
const MIN_PLAUSIBLE_BYTES = 512;

function generate(spec, force) {
    const dest = path.join(FIXTURES, spec.name);
    if (fs.existsSync(dest) && !force) {
        const bytes = fs.statSync(dest).size;
        if (bytes >= MIN_PLAUSIBLE_BYTES) return { ...spec, status: 'present', bytes };
        fs.rmSync(dest, { force: true });
    }
    const ffmpeg = ffmpegPath();
    // Explicit output format for bare .m2v so ffmpeg does not guess from the extension.
    const hasFormat = spec.args.includes('-f');
    const args = ['-v', 'error', '-y', ...spec.args];
    if (!hasFormat) args.push('-f', 'mpeg2video');
    args.push(dest);

    try {
        run(ffmpeg, args, { stdio: ['ignore', 'ignore', 'pipe'] });
        if (spec.patch) spec.patch(dest);
    } catch (err) {
        // Do not leave a truncated or empty file behind for the next run to trust.
        fs.rmSync(dest, { force: true });
        throw err;
    }
    return { ...spec, status: 'generated', bytes: fs.statSync(dest).size };
}

/**
 * Set closed_gop on every group header of an already-encoded stream.
 *
 * ffmpeg's own +cgop produces closed groups with NO leading B pictures, because it moves
 * the B pictures after the I picture in display order too. Real encoders emit the other
 * combination: closed_gop set while the group still opens with B pictures that display
 * before its I picture. That combination is what breaks a decoder that treats closed_gop as
 * permission to decode and emit those B pictures when seeking, and no ffmpeg setting
 * produces it, so the flag is patched in afterwards.
 *
 * group_of_pictures_header is time_code(25) closed_gop(1) broken_link(1), so closed_gop is
 * bit 25 of the header payload: the second-most-significant bit of its fourth byte.
 */
function setClosedGopOnEveryGroup(file) {
    const data = fs.readFileSync(file);
    let groups = 0;
    for (let at = 0; at + 8 <= data.length; at++) {
        if (data[at] === 0 && data[at + 1] === 0 && data[at + 2] === 1 && data[at + 3] === 0xb8) {
            data[at + 7] |= 0x40;
            groups++;
        }
    }
    if (groups === 0) throw new Error('no group headers found to patch');
    fs.writeFileSync(file, data);
}

function main() {
    const args = process.argv.slice(2);

    if (args.includes('--list')) {
        for (const s of FIXTURES_SPEC) console.log(`${s.name}\n   ${s.covers}`);
        console.log(
            '\nNot generatable by ffmpeg at any settings, must be downloaded:\n' +
            '   field pictures, dual-prime motion, concealment motion vectors'
        );
        return;
    }

    const force = args.includes('--force');
    fs.mkdirSync(FIXTURES, { recursive: true });

    let failed = 0;
    for (const spec of FIXTURES_SPEC) {
        try {
            const r = generate(spec, force);
            const kb = (r.bytes / 1024).toFixed(0);
            console.log(`${r.status === 'present' ? 'present  ' : 'generated'} ${r.name}  ${kb} KB`);
        } catch (err) {
            failed++;
            // ffmpeg's final stderr line is a generic "Error initializing output stream";
            // the line that says why is above it. Prefer lines that name the codec.
            let detail = err.message;
            if (err.stderr) {
                const lines = err.stderr.toString().trim().split('\n').map((l) => l.trim()).filter(Boolean);
                const specific = lines.filter((l) => /mpeg2video @|Unrecognized|Invalid|not supported/i.test(l));
                detail = (specific.length ? specific : lines.slice(-2)).join(' | ');
            }
            console.error(`FAILED    ${spec.name}: ${detail}`);
        }
    }

    console.log(`\n${FIXTURES_SPEC.length - failed}/${FIXTURES_SPEC.length} in ${FIXTURES}`);
    if (failed > 0) {
        console.error(
            'Some encoder options differ between ffmpeg releases. Check names with:\n' +
            '  ffmpeg -h encoder=mpeg2video'
        );
        process.exitCode = 1;
    }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
