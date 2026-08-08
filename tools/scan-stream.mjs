// scan-stream.mjs - DEV-TIME ONLY.
//
// Reports what MPEG-2 coding tools a bitstream actually uses, by walking start codes and
// reading the fixed-position fields of the sequence and picture extensions.
//
// Purpose: know what a fixture covers before relying on it. "This stream tests field
// pictures" should be a measurement, not an assumption. It also answers the inverse
// question during development - which corpus streams exercise a tool that just broke.
//
// This is intentionally a shallow parser: it does not decode slices, so it does not need
// the real bitreader. It reads only fields that sit at fixed bit offsets after a start
// code, which is enough for every flag in the coverage matrix.
//
// It accepts a raw elementary stream. For Program/Transport streams, demux first:
//   ffmpeg -i in.ts -c:v copy -f mpeg2video out.m2v
//
// Usage:
//   node tools/scan-stream.mjs <file.m2v> [...]

import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const PICTURE_START = 0x00;
const SEQUENCE_HEADER = 0xb3;
const EXTENSION_START = 0xb5;
const GOP_START = 0xb8;
const SEQUENCE_END = 0xb7;

const EXT_SEQUENCE = 1;
const EXT_SEQUENCE_DISPLAY = 2;
const EXT_QUANT_MATRIX = 3;
const EXT_PICTURE_CODING = 8;

const PICTURE_TYPE = { 1: 'I', 2: 'P', 3: 'B', 4: 'D' };
const PICTURE_STRUCTURE = { 0: 'reserved', 1: 'top field', 2: 'bottom field', 3: 'frame' };
const FRAME_MOTION_TYPE = { 0: 'reserved', 1: 'field', 2: 'frame', 3: 'dual-prime' };
const FIELD_MOTION_TYPE = { 0: 'reserved', 1: 'field', 2: '16x8', 3: 'dual-prime' };
const CHROMA_FORMAT = { 0: 'reserved', 1: '4:2:0', 2: '4:2:2', 3: '4:4:4' };

// Frame rate codes 1..8 (ISO/IEC 13818-2 Table 6-4).
const FRAME_RATE = {
    1: '24000/1001', 2: '24', 3: '25', 4: '30000/1001',
    5: '30', 6: '50', 7: '60000/1001', 8: '60',
};

function tally(map, key) {
    map.set(key, (map.get(key) || 0) + 1);
}

function formatTally(map, labels) {
    if (map.size === 0) return '(none)';
    return [...map.entries()]
        .sort((a, b) => a[0] - b[0])
        .map(([k, v]) => `${labels ? labels[k] ?? k : k}=${v}`)
        .join(' ');
}

export function scan(bytes) {
    const r = {
        sequenceHeaders: 0,
        gops: 0,
        pictures: 0,
        pictureCodingExtensions: 0,
        sequenceEnd: 0,
        isMpeg2: false,
        sequence: null,
        pictureType: new Map(),
        pictureStructure: new Map(),
        intraDcPrecision: new Map(),
        qScaleType: new Map(),
        intraVlcFormat: new Map(),
        alternateScan: new Map(),
        concealmentMv: new Map(),
        framePredFrameDct: new Map(),
        progressiveFrame: new Map(),
        topFieldFirst: new Map(),
        repeatFirstField: new Map(),
        customIntraMatrix: 0,
        customNonIntraMatrix: 0,
        quantMatrixExtensions: 0,
        sequenceDisplayExtensions: 0,
        fCodes: new Set(),
    };

    const n = bytes.length;
    for (let i = 0; i + 5 < n; i++) {
        if (bytes[i] !== 0 || bytes[i + 1] !== 0 || bytes[i + 2] !== 1) continue;
        const code = bytes[i + 3];
        const p = i + 4;

        if (code === SEQUENCE_HEADER) {
            r.sequenceHeaders++;
            if (!r.sequence) {
                const horizontal = (bytes[p] << 4) | (bytes[p + 1] >> 4);
                const vertical = ((bytes[p + 1] & 0x0f) << 8) | bytes[p + 2];
                const aspect = bytes[p + 3] >> 4;
                const frameRateCode = bytes[p + 3] & 0x0f;
                const bitRateValue = (bytes[p + 4] << 10) | (bytes[p + 5] << 2) | (bytes[p + 6] >> 6);
                r.sequence = {
                    width: horizontal,
                    height: vertical,
                    aspectCode: aspect,
                    frameRateCode,
                    frameRate: FRAME_RATE[frameRateCode] || `reserved(${frameRateCode})`,
                    bitrateKbps: Math.round((bitRateValue * 400) / 1000),
                };
            }
            // load_intra_quantiser_matrix is the bit right after the 1-bit
            // constrained_parameters_flag, which follows the 10-bit vbv_buffer_size_value.
            const loadIntra = (bytes[p + 7] >> 5) & 1;
            if (loadIntra) r.customIntraMatrix++;
            else if (((bytes[p + 7] >> 4) & 1) === 1) r.customNonIntraMatrix++;
        } else if (code === GOP_START) {
            r.gops++;
        } else if (code === SEQUENCE_END) {
            r.sequenceEnd++;
        } else if (code === PICTURE_START) {
            r.pictures++;
            const codingType = (bytes[p + 1] >> 3) & 0x07;
            tally(r.pictureType, codingType);
        } else if (code === EXTENSION_START) {
            const id = bytes[p] >> 4;
            if (id === EXT_SEQUENCE) {
                r.isMpeg2 = true;
                if (r.sequence && r.sequence.profileLevel === undefined) {
                    r.sequence.profileLevel = ((bytes[p] & 0x0f) << 4) | (bytes[p + 1] >> 4);
                    r.sequence.progressiveSequence = (bytes[p + 1] >> 3) & 1;
                    r.sequence.chromaFormat = (bytes[p + 1] >> 1) & 3;
                }
            } else if (id === EXT_SEQUENCE_DISPLAY) {
                r.sequenceDisplayExtensions++;
            } else if (id === EXT_QUANT_MATRIX) {
                r.quantMatrixExtensions++;
            } else if (id === EXT_PICTURE_CODING) {
                r.pictureCodingExtensions++;
                const f00 = bytes[p] & 0x0f;
                const f01 = bytes[p + 1] >> 4;
                const f10 = bytes[p + 1] & 0x0f;
                const f11 = bytes[p + 2] >> 4;
                for (const f of [f00, f01, f10, f11]) if (f !== 15) r.fCodes.add(f);
                tally(r.intraDcPrecision, (bytes[p + 2] >> 2) & 3);
                tally(r.pictureStructure, bytes[p + 2] & 3);
                tally(r.topFieldFirst, (bytes[p + 3] >> 7) & 1);
                tally(r.framePredFrameDct, (bytes[p + 3] >> 6) & 1);
                tally(r.concealmentMv, (bytes[p + 3] >> 5) & 1);
                tally(r.qScaleType, (bytes[p + 3] >> 4) & 1);
                tally(r.intraVlcFormat, (bytes[p + 3] >> 3) & 1);
                tally(r.alternateScan, (bytes[p + 3] >> 2) & 1);
                tally(r.repeatFirstField, (bytes[p + 3] >> 1) & 1);
                tally(r.progressiveFrame, (bytes[p + 4] >> 7) & 1);
            }
        }
    }
    return r;
}

function report(file, r) {
    console.log(`\n=== ${path.basename(file)}`);
    if (!r.sequence) {
        console.log('  no sequence header found - not an MPEG video elementary stream?');
        console.log('  (Program/Transport streams must be demuxed first, see file header)');
        return;
    }
    const s = r.sequence;
    console.log(`  ${s.width}x${s.height}  ${s.frameRate} fps  ~${s.bitrateKbps} kbps`);
    console.log(
        `  ${r.isMpeg2 ? 'MPEG-2' : 'MPEG-1 (no sequence extension)'}` +
        (r.isMpeg2
            ? `  profile_level=0x${(s.profileLevel ?? 0).toString(16)}` +
              `  progressive_sequence=${s.progressiveSequence}` +
              `  chroma=${CHROMA_FORMAT[s.chromaFormat] ?? s.chromaFormat}`
            : '')
    );
    console.log(`  sequence headers=${r.sequenceHeaders} GOPs=${r.gops} pictures=${r.pictures} seq_end=${r.sequenceEnd}`);
    console.log(`  picture_coding_type   ${formatTally(r.pictureType, PICTURE_TYPE)}`);
    console.log(`  picture_structure     ${formatTally(r.pictureStructure, PICTURE_STRUCTURE)}`);
    console.log(`  intra_dc_precision    ${formatTally(r.intraDcPrecision)}`);
    console.log(`  q_scale_type          ${formatTally(r.qScaleType)}`);
    console.log(`  intra_vlc_format      ${formatTally(r.intraVlcFormat)}`);
    console.log(`  alternate_scan        ${formatTally(r.alternateScan)}`);
    console.log(`  concealment_mv        ${formatTally(r.concealmentMv)}`);
    console.log(`  frame_pred_frame_dct  ${formatTally(r.framePredFrameDct)}`);
    console.log(`  progressive_frame     ${formatTally(r.progressiveFrame)}`);
    console.log(`  top_field_first       ${formatTally(r.topFieldFirst)}`);
    console.log(`  repeat_first_field    ${formatTally(r.repeatFirstField)}`);
    console.log(`  f_codes in use        ${[...r.fCodes].sort((a, b) => a - b).join(',') || '(none)'}`);
    console.log(`  custom intra matrices=${r.customIntraMatrix} quant_matrix_ext=${r.quantMatrixExtensions} seq_display_ext=${r.sequenceDisplayExtensions}`);

    const notable = [];
    const fieldPics = (r.pictureStructure.get(1) || 0) + (r.pictureStructure.get(2) || 0);
    if (fieldPics > 0) notable.push(`FIELD PICTURES (${fieldPics})`);
    if ((r.intraVlcFormat.get(1) || 0) > 0) notable.push('table B.15 (intra_vlc_format=1)');
    if ((r.alternateScan.get(1) || 0) > 0) notable.push('alternate scan');
    if ((r.qScaleType.get(1) || 0) > 0) notable.push('non-linear quantiser');
    if ((r.concealmentMv.get(1) || 0) > 0) notable.push('concealment motion vectors');
    if ([...r.intraDcPrecision.keys()].some((k) => k > 0)) notable.push('intra_dc_precision > 0');
    if (s.chromaFormat && s.chromaFormat !== 1) notable.push(`OUT OF SCOPE chroma ${CHROMA_FORMAT[s.chromaFormat]}`);
    if (notable.length) console.log(`  >> exercises: ${notable.join(', ')}`);
}

function main() {
    const files = process.argv.slice(2);
    if (files.length === 0) {
        console.error('Usage: node tools/scan-stream.mjs <file.m2v> [...]');
        process.exit(1);
    }
    for (const f of files) {
        try {
            report(f, scan(fs.readFileSync(f)));
        } catch (err) {
            console.error(`FAILED ${f}: ${err.message}`);
        }
    }
}

// pathToFileURL, not string concatenation: on Windows a path is "D:\x" and the URL form is
// "file:///D:/x", so a hand-built "file://" prefix never matches and main() silently never runs.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
