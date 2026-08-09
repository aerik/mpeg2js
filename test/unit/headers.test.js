import test from 'node:test';
import assert from 'node:assert/strict';
import { BitReader } from '../../src/bitreader.js';
import {
    SequenceState,
    parseQuantMatrixExtension,
    parseSequenceExtension,
    parseSequenceHeader,
    validateSequence,
} from '../../src/sequence.js';
import {
    PictureState,
    parsePictureCodingExtension,
    parsePictureHeader,
    pictureMbHeight,
} from '../../src/picture.js';
import { DEFAULT_INTRA_QUANTISER_MATRIX_RASTER, SCAN_ZIGZAG } from '../../src/tables.js';
import { UnsupportedStreamError } from '../../src/errors.js';
import {
    CHROMA_422,
    LEVEL_HIGH,
    LEVEL_HIGH_1440,
    LEVEL_LOW,
    LEVEL_MAIN,
    MAX_FRAME_DIMENSION,
    PICTURE_STRUCTURE_TOP_FIELD,
    PROFILE_HIGH,
    PROFILE_MAIN,
} from '../../src/constants.js';

/** Minimal MSB-first bit writer, so header layouts can be built exactly as specified. */
class BitWriter {
    constructor() {
        this.bytes = [];
        this.current = 0;
        this.bits = 0;
    }
    write(value, bits) {
        for (let i = bits - 1; i >= 0; i--) {
            this.current = ((this.current << 1) | ((value >>> i) & 1)) & 0xff;
            if (++this.bits === 8) {
                this.bytes.push(this.current);
                this.current = 0;
                this.bits = 0;
            }
        }
        return this;
    }
    marker() {
        return this.write(1, 1);
    }
    toReader() {
        const out = [...this.bytes];
        if (this.bits > 0) out.push((this.current << (8 - this.bits)) & 0xff);
        // Trailing slack so a parser reading a few bits past the end does not report overrun.
        out.push(0, 0, 0, 0);
        return new BitReader(new Uint8Array(out));
    }
}

function writeSequenceHeader(w, opts = {}) {
    w.write(opts.width ?? 720, 12);
    w.write(opts.height ?? 480, 12);
    w.write(opts.aspect ?? 2, 4);
    w.write(opts.frameRateCode ?? 4, 4);
    w.write(opts.bitRateValue ?? 7865, 18);
    w.marker();
    w.write(opts.vbv ?? 112, 10);
    w.write(opts.constrained ? 1 : 0, 1);

    w.write(opts.intraMatrix ? 1 : 0, 1);
    if (opts.intraMatrix) for (const v of opts.intraMatrix) w.write(v, 8);
    w.write(opts.nonIntraMatrix ? 1 : 0, 1);
    if (opts.nonIntraMatrix) for (const v of opts.nonIntraMatrix) w.write(v, 8);
    return w;
}

function writeSequenceExtension(w, opts = {}) {
    const profile = opts.profile ?? PROFILE_MAIN;
    const level = opts.level ?? 8;
    w.write(((opts.escape ? 1 : 0) << 7) | (profile << 4) | level, 8);
    w.write(opts.progressiveSequence ? 1 : 0, 1);
    w.write(opts.chromaFormat ?? 1, 2);
    w.write(opts.horizontalExt ?? 0, 2);
    w.write(opts.verticalExt ?? 0, 2);
    w.write(opts.bitRateExt ?? 0, 12);
    w.marker();
    w.write(opts.vbvExt ?? 0, 8);
    w.write(opts.lowDelay ? 1 : 0, 1);
    w.write(opts.frameRateExtN ?? 0, 2);
    w.write(opts.frameRateExtD ?? 0, 5);
    return w;
}

/** A matrix whose entries are distinguishable from the defaults. */
function distinctMatrix() {
    const m = new Uint8Array(64);
    for (let i = 0; i < 64; i++) m[i] = 1 + (i % 200);
    return m;
}

test('sequence header parses its fields', () => {
    const w = new BitWriter();
    writeSequenceHeader(w, { width: 720, height: 480, frameRateCode: 4, bitRateValue: 7865 });
    const state = new SequenceState();
    parseSequenceHeader(w.toReader(), state, 0);

    assert.equal(state.width, 720);
    assert.equal(state.height, 480);
    assert.equal(state.frameRateCode, 4);
    assert.equal(state.bitrate, 7865 * 400);
    assert.equal(state.hasHeader, true);
});

test('macroblock dimensions round up to cover partial macroblocks', () => {
    const w = new BitWriter();
    writeSequenceHeader(w, { width: 140, height: 100 });
    const state = new SequenceState();
    parseSequenceHeader(w.toReader(), state, 0);
    assert.equal(state.mbWidth, 9, '140 needs 9 macroblocks across');
    assert.equal(state.mbHeight, 7, '100 needs 7 macroblock rows');
});

test('sequence extension widens size, bitrate and vbv beyond the header fields', () => {
    const w = new BitWriter();
    writeSequenceHeader(w, { width: 720, height: 480, bitRateValue: 100 });
    const state = new SequenceState();
    const reader = w.toReader();
    parseSequenceHeader(reader, state, 0);

    const w2 = new BitWriter();
    writeSequenceExtension(w2, { horizontalExt: 1, verticalExt: 0, bitRateExt: 2 });
    parseSequenceExtension(w2.toReader(), state, 0);

    // MPEG-1 has no extension bits at all; these are what allow sizes above 4095.
    assert.equal(state.width, (1 << 12) | 720);
    assert.equal(state.height, 480);
    assert.equal(state.bitRateValue, (2 << 18) | 100);
    assert.equal(state.isMpeg2, true);
});

test('frame rate applies the MPEG-2 extension scaling', () => {
    const state = new SequenceState();
    const w = new BitWriter();
    writeSequenceHeader(w, { frameRateCode: 4 });
    parseSequenceHeader(w.toReader(), state, 0);
    assert.ok(Math.abs(state.frameRate - 30000 / 1001) < 1e-9);

    const w2 = new BitWriter();
    writeSequenceExtension(w2, { frameRateExtN: 1, frameRateExtD: 1 });
    parseSequenceExtension(w2.toReader(), state, 0);
    // n+1 = 2 over d+1 = 2, which is unity, but exercises the arithmetic.
    assert.ok(Math.abs(state.frameRate - 30000 / 1001) < 1e-9);
});

test('sequence header: a custom intra matrix is stored in raster order', () => {
    const transmitted = distinctMatrix();
    const w = new BitWriter();
    writeSequenceHeader(w, { intraMatrix: transmitted });

    const state = new SequenceState();
    parseSequenceHeader(w.toReader(), state, 0);

    // Matrices are transmitted in zigzag order ALWAYS, so entry i of the bitstream belongs
    // at raster position SCAN_ZIGZAG[i]. Storing them unshuffled is a silent quality bug.
    for (let i = 0; i < 64; i++) {
        assert.equal(
            state.intraQuantiserMatrix[SCAN_ZIGZAG[i]],
            transmitted[i],
            `transmitted index ${i}`
        );
    }
});

test('sequence header: load flag 0 REVERTS to the default matrix', () => {
    // The trap. In a sequence header, a zero flag means "use the default", not "keep what
    // you had". A stream that loads a custom matrix in one sequence header and omits it in
    // the next must go back to the default, or every later picture decodes with wrong
    // contrast, forever, while still looking like a plausible image.
    const state = new SequenceState();

    const withCustom = new BitWriter();
    writeSequenceHeader(withCustom, { intraMatrix: distinctMatrix() });
    parseSequenceHeader(withCustom.toReader(), state, 0);
    assert.notDeepEqual(
        Array.from(state.intraQuantiserMatrix),
        Array.from(DEFAULT_INTRA_QUANTISER_MATRIX_RASTER),
        'precondition: the custom matrix must have been loaded'
    );

    const withoutCustom = new BitWriter();
    writeSequenceHeader(withoutCustom, {});
    parseSequenceHeader(withoutCustom.toReader(), state, 0);
    assert.deepEqual(
        Array.from(state.intraQuantiserMatrix),
        Array.from(DEFAULT_INTRA_QUANTISER_MATRIX_RASTER),
        'a sequence header without a matrix must restore the default'
    );
});

test('quant_matrix_extension: load flag 0 leaves the matrix UNCHANGED', () => {
    // The opposite semantic to the sequence header, in an identically named field. Both
    // behaviours are asserted here precisely because they look like they should match.
    const state = new SequenceState();

    const seq = new BitWriter();
    writeSequenceHeader(seq, { intraMatrix: distinctMatrix() });
    parseSequenceHeader(seq.toReader(), state, 0);
    const loaded = Array.from(state.intraQuantiserMatrix);

    const ext = new BitWriter();
    ext.write(0, 1).write(0, 1).write(0, 1).write(0, 1); // all four load flags clear
    parseQuantMatrixExtension(ext.toReader(), state);

    assert.deepEqual(
        Array.from(state.intraQuantiserMatrix),
        loaded,
        'a quant matrix extension with no load flags must change nothing'
    );
});

test('quant_matrix_extension: a loaded luma matrix replaces the chroma matrix too', () => {
    // At 4:2:0 there is only one matrix: load_chroma_intra_quantiser_matrix shall be zero,
    // so chroma can never be given a matrix of its own and must track the luma one.
    //
    // Leaving a stale chroma matrix behind is close to invisible. Luma decodes perfectly and
    // only colour is wrong, by an amount that reads as a colour space quibble rather than a
    // decoder fault. It cost real time to find, hence this test.
    const state = new SequenceState();

    const seq = new BitWriter();
    writeSequenceHeader(seq);
    parseSequenceHeader(seq.toReader(), state, 0);

    const luma = distinctMatrix();
    const ext = new BitWriter();
    ext.write(1, 1);
    for (const v of luma) ext.write(v, 8); // intra_quantiser_matrix, zigzag order
    ext.write(0, 1).write(0, 1).write(0, 1);
    parseQuantMatrixExtension(ext.toReader(), state);

    assert.deepEqual(
        Array.from(state.chromaIntraQuantiserMatrix),
        Array.from(state.intraQuantiserMatrix),
        'chroma must follow the luma intra matrix loaded by a quant_matrix_extension'
    );
    assert.notDeepEqual(
        Array.from(state.intraQuantiserMatrix),
        Array.from(DEFAULT_INTRA_QUANTISER_MATRIX_RASTER),
        'the test matrix must actually differ from the default, or it proves nothing'
    );
});

test('quant_matrix_extension: a chroma matrix loaded afterwards wins', () => {
    // Only legal at 4:2:2 and above, but the ordering is what makes the rule above safe:
    // the luma copy happens first so an explicit chroma matrix can still override it.
    const state = new SequenceState();

    const seq = new BitWriter();
    writeSequenceHeader(seq);
    parseSequenceHeader(seq.toReader(), state, 0);

    const luma = distinctMatrix();
    const chroma = distinctMatrix().map((v) => Math.min(255, v + 3));

    const ext = new BitWriter();
    ext.write(1, 1);
    for (const v of luma) ext.write(v, 8);
    ext.write(0, 1); // load_non_intra_quantiser_matrix
    ext.write(1, 1);
    for (const v of chroma) ext.write(v, 8);
    ext.write(0, 1); // load_chroma_non_intra_quantiser_matrix
    parseQuantMatrixExtension(ext.toReader(), state);

    assert.notDeepEqual(
        Array.from(state.chromaIntraQuantiserMatrix),
        Array.from(state.intraQuantiserMatrix),
        'an explicitly loaded chroma matrix must survive the luma copy'
    );
});

test('pictureMbHeight halves the frame height for a field picture', () => {
    // A field picture covers every other frame row, so it has half the macroblock rows.
    // Using the frame value writes past the end of the field, and the two agree for no
    // real resolution, so getting it wrong is caught immediately or not at all.
    const sequence = new SequenceState();
    const seq = new BitWriter();
    writeSequenceHeader(seq, { height: 480 });
    parseSequenceHeader(seq.toReader(), sequence, 0);
    const ext = new BitWriter();
    writeSequenceExtension(ext, { progressiveSequence: false });
    parseSequenceExtension(ext.toReader(), sequence, 0);

    const framePicture = new PictureState();
    const fieldPicture = new PictureState();
    fieldPicture.pictureStructure = PICTURE_STRUCTURE_TOP_FIELD;

    assert.equal(sequence.mbHeight, 30, 'interlaced 480 lines is 30 macroblock rows');
    assert.equal(pictureMbHeight(sequence, framePicture), 30);
    assert.equal(pictureMbHeight(sequence, fieldPicture), 15);
});

test('validateSequence rejects 4:2:2 and non-Main profiles with typed errors', () => {
    const base = () => {
        const state = new SequenceState();
        const w = new BitWriter();
        writeSequenceHeader(w, {});
        parseSequenceHeader(w.toReader(), state, 0);
        return state;
    };

    const chroma422 = base();
    const w1 = new BitWriter();
    writeSequenceExtension(w1, { chromaFormat: CHROMA_422 });
    parseSequenceExtension(w1.toReader(), chroma422, 0);
    assert.throws(() => validateSequence(chroma422, 0), UnsupportedStreamError);

    const highProfile = base();
    const w2 = new BitWriter();
    writeSequenceExtension(w2, { profile: PROFILE_HIGH });
    parseSequenceExtension(w2.toReader(), highProfile, 0);
    assert.throws(() => validateSequence(highProfile, 0), UnsupportedStreamError);

    const ok = base();
    const w3 = new BitWriter();
    writeSequenceExtension(w3, { profile: PROFILE_MAIN, chromaFormat: 1, level: 8 });
    parseSequenceExtension(w3.toReader(), ok, 0);
    validateSequence(ok, 0);
});

test('validateSequence accepts every level defined for Main Profile', () => {
    // All four levels share the coding tools; they differ only in how large and how fast a
    // stream may be, and nothing here is sized to a particular level. High Level is what
    // DICOM PS3.5 8.2.6 requires, so rejecting it would put transfer syntax
    // 1.2.840.10008.1.2.4.101 out of reach for no implementation reason.
    const build = (level) => {
        const state = new SequenceState();
        const w = new BitWriter();
        writeSequenceHeader(w, { width: 1920, height: 1080 });
        parseSequenceHeader(w.toReader(), state, 0);
        const x = new BitWriter();
        writeSequenceExtension(x, { profile: PROFILE_MAIN, level });
        parseSequenceExtension(x.toReader(), state, 0);
        return state;
    };

    for (const level of [LEVEL_LOW, LEVEL_MAIN, LEVEL_HIGH_1440, LEVEL_HIGH]) {
        validateSequence(build(level), 0);
    }

    // Values the specification does not define. A level this table does not know means a
    // header that was not understood, which is worth refusing rather than guessing at.
    for (const level of [0, 1, 5, 7, 9, 15]) {
        assert.throws(
            () => validateSequence(build(level), 0),
            (err) => err instanceof UnsupportedStreamError && err.detail.reason === 'level',
            `level ${level} is reserved and should be refused`
        );
    }
});

test('validateSequence refuses a frame too large to allocate buffers for', () => {
    // horizontal_size and vertical_size are 14 bits each, so a corrupt header can ask for a
    // frame around 16383x16383. That is roughly 400 MB for one frame buffer and several times
    // that once the pool fills, which is an out-of-memory crash rather than a decode failure.
    // The cap is a resource limit and sits far above any real stream, so this is the only way
    // to reach it.
    const state = new SequenceState();
    const w = new BitWriter();
    writeSequenceHeader(w, { width: 4095, height: 4095 });
    parseSequenceHeader(w.toReader(), state, 0);
    const x = new BitWriter();
    // The two extension bits carry the high bits of each size, giving 16383x16383.
    writeSequenceExtension(x, { profile: PROFILE_MAIN, horizontalExt: 3, verticalExt: 3 });
    parseSequenceExtension(x.toReader(), state, 0);

    assert.ok(state.width > MAX_FRAME_DIMENSION, 'the fixture must actually exceed the cap');
    assert.throws(
        () => validateSequence(state, 0),
        (err) => err instanceof UnsupportedStreamError && err.detail.reason === 'size'
    );
});

test('validateSequence reports MPEG-1 (no sequence extension) distinctly', () => {
    const state = new SequenceState();
    const w = new BitWriter();
    writeSequenceHeader(w, {});
    parseSequenceHeader(w.toReader(), state, 0);
    assert.throws(
        () => validateSequence(state, 0),
        (err) => err instanceof UnsupportedStreamError && err.detail.reason === 'mpeg1'
    );
});

test('picture header consumes the MPEG-1 legacy fields without using them', () => {
    // full_pel_*_vector and the header f_codes are MPEG-1 leftovers. They must be READ, so
    // the bit position stays correct, and IGNORED, because MPEG-2 carries the real f_codes
    // in picture_coding_extension. A decoder that uses them gets every motion vector wrong.
    const w = new BitWriter();
    w.write(3, 10);      // temporal_reference
    w.write(3, 3);       // picture_coding_type = B, which carries both legacy field pairs
    w.write(0xffff, 16); // vbv_delay
    w.write(1, 1).write(7, 3); // full_pel_forward_vector, forward_f_code
    w.write(1, 1).write(7, 3); // full_pel_backward_vector, backward_f_code
    w.write(0, 1);       // terminating extra_bit_picture
    w.write(0b10101010, 8); // sentinel: must be the very next thing readable

    const reader = w.toReader();
    const picture = new PictureState();
    parsePictureHeader(reader, picture, 0);

    assert.equal(picture.codingType, 3);
    assert.equal(picture.temporalReference, 3);
    // The legacy f_code of 7 must NOT have leaked into the real f_code state.
    assert.deepEqual(picture.fCode, [[15, 15], [15, 15]]);
    assert.equal(reader.read(8), 0b10101010, 'bit position must be exactly past the header');
});

test('picture header consumes extra_information_picture bytes', () => {
    const w = new BitWriter();
    w.write(0, 10).write(1, 3).write(0, 16); // I picture, no legacy fields
    w.write(1, 1).write(0xaa, 8);            // one extra information byte
    w.write(1, 1).write(0xbb, 8);            // and another
    w.write(0, 1);                           // terminator
    w.write(0b11001100, 8);                  // sentinel

    const reader = w.toReader();
    parsePictureHeader(reader, new PictureState(), 0);
    assert.equal(reader.read(8), 0b11001100);
});

test('picture_coding_extension indexes f_code as [direction][component]', () => {
    // Four distinct values, so a transposition cannot pass. In progressive content these
    // are usually all equal, which is exactly why a swap goes unnoticed until interlaced
    // material shows up.
    const w = new BitWriter();
    w.write(1, 4); // f_code[forward][horizontal]
    w.write(2, 4); // f_code[forward][vertical]
    w.write(3, 4); // f_code[backward][horizontal]
    w.write(4, 4); // f_code[backward][vertical]
    w.write(2, 2); // intra_dc_precision
    w.write(PICTURE_STRUCTURE_TOP_FIELD, 2);
    w.write(1, 1); // top_field_first
    w.write(0, 1); // frame_pred_frame_dct
    w.write(1, 1); // concealment_motion_vectors
    w.write(1, 1); // q_scale_type
    w.write(1, 1); // intra_vlc_format
    w.write(1, 1); // alternate_scan
    w.write(0, 1); // repeat_first_field
    w.write(0, 1); // chroma_420_type
    w.write(0, 1); // progressive_frame
    w.write(0, 1); // composite_display_flag

    const picture = new PictureState();
    parsePictureCodingExtension(w.toReader(), picture, 0);

    assert.equal(picture.fCode[0][0], 1);
    assert.equal(picture.fCode[0][1], 2);
    assert.equal(picture.fCode[1][0], 3);
    assert.equal(picture.fCode[1][1], 4);
    assert.equal(picture.intraDcPrecision, 2);
    assert.equal(picture.pictureStructure, PICTURE_STRUCTURE_TOP_FIELD);
    assert.equal(picture.intraVlcFormat, true);
    assert.equal(picture.alternateScan, true);
    assert.equal(picture.qScaleType, true);
    assert.equal(picture.concealmentMotionVectors, true);
    assert.equal(picture.isFramePicture, false);
});

test('a field picture covers half the macroblock rows of a frame', () => {
    const sequence = new SequenceState();
    const w = new BitWriter();
    writeSequenceHeader(w, { width: 720, height: 480 });
    parseSequenceHeader(w.toReader(), sequence, 0);
    assert.equal(sequence.mbHeight, 30);

    const frame = new PictureState();
    assert.equal(pictureMbHeight(sequence, frame), 30);

    const field = new PictureState();
    field.pictureStructure = PICTURE_STRUCTURE_TOP_FIELD;
    assert.equal(
        pictureMbHeight(sequence, field),
        15,
        'using the frame row count for a field picture walks past the end of the picture'
    );
});
