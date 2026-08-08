import test from 'node:test';
import assert from 'node:assert/strict';
import {
    CONTAINER_ELEMENTARY,
    CONTAINER_PROGRAM,
    CONTAINER_TRANSPORT,
    CONTAINER_UNKNOWN,
    detectContainer,
    detectTransportLayout,
} from '../../src/demux/detect.js';
import { demuxProgramStream } from '../../src/demux/program.js';
import { demuxElementaryStream } from '../../src/demux/elementary.js';
import { BitstreamError } from '../../src/errors.js';

/** Build a program stream from parts, so the demuxer sees a realistic byte layout. */
class ProgramStreamBuilder {
    constructor() {
        this.bytes = [];
    }
    startCode(id) {
        this.bytes.push(0x00, 0x00, 0x01, id);
        return this;
    }
    pack() {
        this.startCode(0xba);
        // MPEG-2 pack header: top bits '01', 10 fixed bytes, no stuffing.
        this.bytes.push(0x44, 0x00, 0x04, 0x00, 0x04, 0x01, 0x00, 0x7b, 0x37, 0xf8);
        return this;
    }
    /** A PES packet with an MPEG-2 style header and no optional fields. */
    pes(streamId, payload, { pts = null } = {}) {
        const headerData = [];
        let ptsDtsFlags = 0;
        if (pts !== null) {
            ptsDtsFlags = 0x02;
            // 33-bit timestamp across 5 bytes with marker bits, prefix '0010'.
            const hi = Math.floor(pts / 0x40000000) & 0x07;
            const mid = Math.floor(pts / 0x8000) & 0x7fff;
            const lo = pts & 0x7fff;
            headerData.push(0x20 | (hi << 1) | 1);
            headerData.push((mid >> 7) & 0xff, ((mid & 0x7f) << 1) | 1);
            headerData.push((lo >> 7) & 0xff, ((lo & 0x7f) << 1) | 1);
        }
        const body = [0x80, ptsDtsFlags << 6, headerData.length, ...headerData, ...payload];
        this.startCode(streamId);
        this.bytes.push((body.length >> 8) & 0xff, body.length & 0xff);
        this.bytes.push(...body);
        return this;
    }
    end() {
        this.startCode(0xb9);
        return this;
    }
    build() {
        return new Uint8Array(this.bytes);
    }
}

/** A minimal but valid-looking video elementary stream payload. */
function videoPayload(marker) {
    return [0x00, 0x00, 0x01, 0xb3, marker, 0x11, 0x22, 0x33];
}

test('detects an elementary stream by its sequence header', () => {
    const data = new Uint8Array([0x00, 0x00, 0x01, 0xb3, 0x2d, 0x01, 0xe0]);
    const r = detectContainer(data);
    assert.equal(r.container, CONTAINER_ELEMENTARY);
    assert.equal(r.offset, 0);
});

test('detects an elementary stream after leading garbage', () => {
    const data = new Uint8Array([0xde, 0xad, 0xbe, 0xef, 0x00, 0x00, 0x01, 0xb3, 0x2d]);
    const r = detectContainer(data);
    assert.equal(r.container, CONTAINER_ELEMENTARY);
    assert.equal(r.offset, 4);
});

test('detects a program stream by its pack header', () => {
    const data = new ProgramStreamBuilder().pack().pes(0xe0, videoPayload(1)).build();
    const r = detectContainer(data);
    assert.equal(r.container, CONTAINER_PROGRAM);
});

test('detects a transport stream from repeating sync bytes', () => {
    const packets = 20;
    const data = new Uint8Array(188 * packets);
    for (let i = 0; i < packets; i++) {
        data[i * 188] = 0x47;
        data[i * 188 + 1] = 0x40;
    }
    const r = detectContainer(data);
    assert.equal(r.container, CONTAINER_TRANSPORT);
    assert.equal(r.packetSize, 188);
    assert.equal(r.offset, 0);
});

test('a single stray 0x47 is not a transport stream', () => {
    // 0x47 is an ordinary byte. Testing offset 0 alone misidentifies real files, which is
    // why detection is scored over repeated positions.
    const data = new Uint8Array(4096);
    data[0] = 0x47;
    assert.equal(detectTransportLayout(data), null);
});

test('detects a transport stream that starts after leading garbage', () => {
    const offset = 37;
    const data = new Uint8Array(offset + 188 * 12);
    for (let i = 0; i < 12; i++) data[offset + i * 188] = 0x47;
    const r = detectTransportLayout(data);
    assert.ok(r, 'expected a transport layout');
    assert.equal(r.packetSize, 188);
    assert.equal(r.offset, offset);
});

test('reports unknown for data that is no container at all', () => {
    const data = new Uint8Array(1024).fill(0xaa);
    assert.equal(detectContainer(data).container, CONTAINER_UNKNOWN);
});

test('program stream demux extracts video and discards audio', () => {
    const data = new ProgramStreamBuilder()
        .pack()
        .pes(0xc0, [0xde, 0xad, 0xbe, 0xef])   // audio, must be dropped
        .pes(0xe0, videoPayload(1))
        .pes(0xbd, [0x01, 0x02])               // private stream, must be dropped
        .pes(0xe0, videoPayload(2))
        .end()
        .build();

    const { video, stats } = demuxProgramStream(data);
    assert.equal(stats.videoPackets, 2);
    assert.ok(stats.skippedPackets >= 2, 'audio and private streams must be skipped');

    // The two video payloads concatenate, and nothing else appears.
    assert.deepEqual(Array.from(video), [...videoPayload(1), ...videoPayload(2)]);
});

test('start-code-like bytes inside an audio payload do not corrupt the video stream', () => {
    // This is the rule the demuxer is built around: advance by PES_packet_length, never
    // scan for the next start code. Audio and private payloads contain arbitrary bytes,
    // and those bytes routinely look exactly like start codes. A scanning demuxer splices
    // them into the elementary stream and produces corruption that only surfaces much
    // later, deep inside the decoder.
    const boobyTrapped = [0x00, 0x00, 0x01, 0xb3, 0xff, 0x00, 0x00, 0x01, 0x00, 0xee];

    const data = new ProgramStreamBuilder()
        .pack()
        .pes(0xc0, boobyTrapped)
        .pes(0xe0, videoPayload(1))
        .end()
        .build();

    const { video } = demuxProgramStream(data);
    assert.deepEqual(
        Array.from(video),
        videoPayload(1),
        'audio payload bytes must not leak into the video elementary stream'
    );
});

test('program stream demux records presentation timestamps against video offsets', () => {
    const data = new ProgramStreamBuilder()
        .pack()
        .pes(0xe0, videoPayload(1), { pts: 900000 })
        .pes(0xe0, videoPayload(2), { pts: 903003 })
        .end()
        .build();

    const { pts } = demuxProgramStream(data);
    assert.equal(pts.length, 2);
    assert.equal(pts[0].pts, 900000);
    assert.equal(pts[0].offset, 0);
    assert.equal(pts[1].pts, 903003);
    assert.equal(pts[1].offset, videoPayload(1).length);
});

test('program stream demux locks onto one video stream id', () => {
    const data = new ProgramStreamBuilder()
        .pack()
        .pes(0xe0, videoPayload(1))
        .pes(0xe1, videoPayload(9))  // a second video stream: not the one we picked
        .pes(0xe0, videoPayload(2))
        .end()
        .build();

    const { video, videoStreamId } = demuxProgramStream(data);
    assert.equal(videoStreamId, 0xe0);
    assert.deepEqual(Array.from(video), [...videoPayload(1), ...videoPayload(2)]);
});

test('program stream demux fails clearly when there is no video', () => {
    const data = new ProgramStreamBuilder().pack().pes(0xc0, [1, 2, 3, 4]).end().build();
    assert.throws(() => demuxProgramStream(data), BitstreamError);
});

test('elementary demux trims leading bytes before the first sequence header', () => {
    const data = new Uint8Array([0xff, 0xff, 0x00, 0x00, 0x01, 0xb3, 0x2d, 0x01]);
    const { video, stats } = demuxElementaryStream(data);
    assert.equal(stats.skippedLeadingBytes, 2);
    assert.deepEqual(Array.from(video), [0x00, 0x00, 0x01, 0xb3, 0x2d, 0x01]);
});

test('elementary demux fails when there is no sequence header', () => {
    assert.throws(
        () => demuxElementaryStream(new Uint8Array([0x00, 0x00, 0x01, 0x00, 0xaa])),
        BitstreamError
    );
});
