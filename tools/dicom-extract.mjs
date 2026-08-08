// dicom-extract.mjs - DEV-TIME ONLY. Not part of the library.
//
// Pulls the encapsulated pixel data out of a DICOM file and writes it as a raw MPEG
// stream, so real-world MPEG-2 can be used as a test fixture.
//
// This deliberately lives in tools/ and not in src/. The library does not know about
// DICOM: it takes MPEG-2 bytes and decodes them. Extraction is a fixture-building step.
//
// Only enough DICOM is implemented to walk to (7FE0,0010) and concatenate its fragments.
// Encapsulated transfer syntaxes always use Explicit VR Little Endian for the dataset,
// which is the only encoding this needs to handle.
//
// Usage:
//   node tools/dicom-extract.mjs                       # default input dir -> test/fixtures
//   node tools/dicom-extract.mjs <fileOrDir> [outDir]

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '..');

// The real MPEG-2 endoscopy study this decoder is being built against.
const DEFAULT_INPUT =
    'D:\\UserData\\Downloads\\59-46079-1.2.276.0.67.5.158445890102671.20260807191424091.2';
const DEFAULT_OUTDIR = path.join(REPO, 'test', 'fixtures');

// Transfer syntax UIDs whose pixel data is an encapsulated MPEG stream.
const MPEG_TRANSFER_SYNTAXES = new Map([
    ['1.2.840.10008.1.2.4.100', { name: 'MPEG2 MP@ML', ext: 'mpg' }],
    ['1.2.840.10008.1.2.4.100.1', { name: 'MPEG2 MP@ML (fragmentable)', ext: 'mpg' }],
    ['1.2.840.10008.1.2.4.101', { name: 'MPEG2 MP@HL', ext: 'mpg' }],
    ['1.2.840.10008.1.2.4.101.1', { name: 'MPEG2 MP@HL (fragmentable)', ext: 'mpg' }],
    ['1.2.840.10008.1.2.4.102', { name: 'MPEG-4 AVC/H.264 HP@4.1', ext: 'mp4' }],
    ['1.2.840.10008.1.2.4.103', { name: 'MPEG-4 AVC/H.264 BD', ext: 'mp4' }],
    ['1.2.840.10008.1.2.4.107', { name: 'HEVC/H.265 Main@5.1', ext: 'mp4' }],
    ['1.2.840.10008.1.2.4.108', { name: 'HEVC/H.265 Main10@5.1', ext: 'mp4' }],
]);

// VRs that carry 2 reserved bytes followed by a 32-bit length.
const LONG_FORM_VR = new Set(['OB', 'OW', 'OF', 'OD', 'OL', 'OV', 'SQ', 'UT', 'UC', 'UR', 'UN']);

const UNDEFINED_LENGTH = 0xffffffff;
const ITEM_TAG = 0xfffee000;
const ITEM_DELIM_TAG = 0xfffee00d;
const SEQ_DELIM_TAG = 0xfffee0dd;
const PIXEL_DATA_TAG = 0x7fe00010;

function tagAt(buf, off) {
    // DICOM tags are stored group-then-element, each little-endian.
    return ((buf.readUInt16LE(off) << 16) >>> 0) + buf.readUInt16LE(off + 2);
}

function readMeta(buf) {
    if (buf.length < 132 || buf.toString('latin1', 128, 132) !== 'DICM') {
        throw new Error('not a Part 10 DICOM file (missing DICM magic at offset 128)');
    }
    // The file meta group is always Explicit VR Little Endian regardless of the dataset's
    // transfer syntax. (0002,0000) gives its length in bytes after that element.
    let off = 132;
    if (tagAt(buf, off) !== 0x00020000) {
        throw new Error('missing (0002,0000) file meta group length');
    }
    const groupLenValueLen = buf.readUInt16LE(off + 6);
    const metaEnd = off + 8 + groupLenValueLen + buf.readUInt32LE(off + 8);
    off += 8 + groupLenValueLen;

    let transferSyntax = null;
    while (off < metaEnd && off + 8 <= buf.length) {
        const tag = tagAt(buf, off);
        const vr = buf.toString('latin1', off + 4, off + 6);
        let len;
        let valueOff;
        if (LONG_FORM_VR.has(vr)) {
            len = buf.readUInt32LE(off + 8);
            valueOff = off + 12;
        } else {
            len = buf.readUInt16LE(off + 6);
            valueOff = off + 8;
        }
        if (tag === 0x00020010) {
            // UIDs are padded to even length with a NUL.
            transferSyntax = buf.toString('latin1', valueOff, valueOff + len).replace(/\0+$/, '');
        }
        off = valueOff + len;
    }
    if (!transferSyntax) throw new Error('missing (0002,0010) TransferSyntaxUID');
    return { transferSyntax, datasetStart: metaEnd };
}

// Skip a sequence or encapsulated element that was coded with undefined length, by walking
// its items until the sequence delimitation item. Returns the offset just past it.
function skipUndefinedLength(buf, off) {
    while (off + 8 <= buf.length) {
        const tag = tagAt(buf, off);
        const len = buf.readUInt32LE(off + 4);
        off += 8;
        if (tag === SEQ_DELIM_TAG) return off;
        if (tag === ITEM_TAG) {
            if (len === UNDEFINED_LENGTH) {
                off = skipUndefinedLengthItem(buf, off);
            } else {
                off += len;
            }
        } else if (tag === ITEM_DELIM_TAG) {
            // Stray delimiter; keep going.
        } else {
            throw new Error(`unexpected tag 0x${tag.toString(16)} inside undefined-length element`);
        }
    }
    return off;
}

// An undefined-length *item* holds a nested dataset terminated by an item delimiter.
function skipUndefinedLengthItem(buf, off) {
    while (off + 8 <= buf.length) {
        const tag = tagAt(buf, off);
        if (tag === ITEM_DELIM_TAG) return off + 8;
        off = skipElement(buf, off);
    }
    return off;
}

// Advance past one Explicit VR Little Endian element. Returns the next element's offset.
function skipElement(buf, off) {
    const tag = tagAt(buf, off);
    if (tag === ITEM_TAG || tag === ITEM_DELIM_TAG || tag === SEQ_DELIM_TAG) {
        // Items carry no VR.
        const len = buf.readUInt32LE(off + 4);
        return len === UNDEFINED_LENGTH ? off + 8 : off + 8 + len;
    }
    const vr = buf.toString('latin1', off + 4, off + 6);
    let len;
    let valueOff;
    if (LONG_FORM_VR.has(vr)) {
        len = buf.readUInt32LE(off + 8);
        valueOff = off + 12;
    } else {
        len = buf.readUInt16LE(off + 6);
        valueOff = off + 8;
    }
    if (len === UNDEFINED_LENGTH) return skipUndefinedLength(buf, valueOff);
    return valueOff + len;
}

// Walk the dataset to (7FE0,0010) and concatenate its fragments.
// Encapsulated pixel data is: (7FE0,0010) OB, undefined length, then items. The first item
// is the Basic Offset Table, which is metadata and must not be included in the output.
function extractPixelFragments(buf, datasetStart) {
    let off = datasetStart;
    while (off + 8 <= buf.length) {
        const tag = tagAt(buf, off);
        if (tag === PIXEL_DATA_TAG) {
            const vr = buf.toString('latin1', off + 4, off + 6);
            const len = LONG_FORM_VR.has(vr) ? buf.readUInt32LE(off + 8) : buf.readUInt16LE(off + 6);
            const valueOff = LONG_FORM_VR.has(vr) ? off + 12 : off + 8;
            if (len !== UNDEFINED_LENGTH) {
                throw new Error('pixel data is native (not encapsulated); nothing to extract');
            }
            return readFragments(buf, valueOff);
        }
        const next = skipElement(buf, off);
        if (next <= off) throw new Error(`parser made no progress at offset ${off}`);
        off = next;
    }
    throw new Error('no (7FE0,0010) pixel data element found');
}

function readFragments(buf, off) {
    const fragments = [];
    let isFirstItem = true;
    let basicOffsetTableEntries = 0;

    while (off + 8 <= buf.length) {
        const tag = tagAt(buf, off);
        const len = buf.readUInt32LE(off + 4);
        off += 8;
        if (tag === SEQ_DELIM_TAG) break;
        if (tag !== ITEM_TAG) {
            throw new Error(`unexpected tag 0x${tag.toString(16)} in encapsulated pixel data`);
        }
        if (isFirstItem) {
            // Basic Offset Table. Metadata about fragment positions, not stream content.
            basicOffsetTableEntries = len / 4;
            isFirstItem = false;
        } else {
            fragments.push(buf.subarray(off, off + len));
        }
        off += len;
    }
    return { fragments, basicOffsetTableEntries };
}

// Describe what container the extracted bytes actually are, so a wrong extraction is
// obvious immediately rather than at decode time.
function describeStream(bytes) {
    if (bytes.length >= 4 && bytes[0] === 0 && bytes[1] === 0 && bytes[2] === 1) {
        if (bytes[3] === 0xba) return 'MPEG Program Stream (pack header)';
        if (bytes[3] === 0xb3) return 'MPEG video elementary stream (sequence header)';
        return `MPEG start code 0x${bytes[3].toString(16)}`;
    }
    if (bytes.length > 188 && bytes[0] === 0x47 && bytes[188] === 0x47) {
        return 'MPEG Transport Stream (188-byte)';
    }
    if (bytes.length >= 8 && bytes.toString('latin1', 4, 8) === 'ftyp') return 'ISO BMFF / MP4';
    return 'unrecognised';
}

function extractFile(file, outDir) {
    const buf = fs.readFileSync(file);
    const { transferSyntax, datasetStart } = readMeta(buf);
    const info = MPEG_TRANSFER_SYNTAXES.get(transferSyntax);
    if (!info) {
        return { file, skipped: true, reason: `not an encapsulated video syntax (${transferSyntax})` };
    }

    const { fragments, basicOffsetTableEntries } = extractPixelFragments(buf, datasetStart);
    if (fragments.length === 0) throw new Error('encapsulated pixel data contained no fragments');

    const bytes = Buffer.concat(fragments);
    const base = path.basename(file).replace(/\.dcm$/i, '');
    const outFile = path.join(outDir, `${base}.${info.ext}`);
    fs.mkdirSync(outDir, { recursive: true });
    fs.writeFileSync(outFile, bytes);

    return {
        file,
        outFile,
        transferSyntax,
        codec: info.name,
        fragments: fragments.length,
        basicOffsetTableEntries,
        bytes: bytes.length,
        container: describeStream(bytes),
    };
}

function collectInputs(target) {
    const stat = fs.statSync(target);
    if (stat.isFile()) return [target];
    return fs
        .readdirSync(target)
        .filter((f) => f.toLowerCase().endsWith('.dcm'))
        .map((f) => path.join(target, f))
        .sort();
}

function main() {
    const target = process.argv[2] || DEFAULT_INPUT;
    const outDir = process.argv[3] || DEFAULT_OUTDIR;

    if (!fs.existsSync(target)) {
        console.error(`Input not found: ${target}`);
        console.error('Usage: node tools/dicom-extract.mjs <fileOrDir> [outDir]');
        process.exit(1);
    }

    const inputs = collectInputs(target);
    if (inputs.length === 0) {
        console.error(`No .dcm files under ${target}`);
        process.exit(1);
    }

    let extracted = 0;
    let skipped = 0;
    let failed = 0;

    for (const file of inputs) {
        try {
            const r = extractFile(file, outDir);
            if (r.skipped) {
                skipped++;
                continue;
            }
            extracted++;
            const mb = (r.bytes / 1048576).toFixed(2);
            console.log(`${path.basename(r.outFile)}`);
            console.log(`   ${r.codec}  ${r.fragments} fragment(s), BOT entries ${r.basicOffsetTableEntries}`);
            console.log(`   ${mb} MB  ->  ${r.container}`);
        } catch (err) {
            failed++;
            console.error(`FAILED ${path.basename(file)}: ${err.message}`);
        }
    }

    console.log(`\n${extracted} extracted, ${skipped} skipped (non-video), ${failed} failed`);
    console.log(`Output: ${outDir}`);
    if (failed > 0) process.exit(1);
}

main();
