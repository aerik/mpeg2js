// MPEG-2 Transport Stream demuxer (ISO/IEC 13818-1).
//
// A transport stream is a flat run of fixed-size packets, each tagged with a PID. Finding
// the video means reading the program tables to learn which PID carries it, then
// reassembling that PID's PES packets.
//
// Packet size and alignment come from detect.js, which scores sync-byte positions rather
// than trusting byte 0, because captures routinely begin mid-packet.

import { BitstreamError, UnsupportedStreamError } from '../errors.js';
import {
    SEQUENCE_HEADER_CODE,
    TS_PACKET_SIZE,
    TS_PACKET_SIZE_M2TS,
    TS_STREAM_TYPE_MPEG1_VIDEO,
    TS_STREAM_TYPE_MPEG2_VIDEO,
    TS_SYNC_BYTE,
} from '../constants.js';
import { findStartCodeWhere } from '../bitreader.js';
import { detectTransportLayout } from './detect.js';

const PAT_PID = 0x0000;
const NULL_PID = 0x1fff;

/** M2TS packets carry a 4-byte arrival timestamp before the sync byte. */
function payloadStartFor(packetSize) {
    return packetSize === TS_PACKET_SIZE_M2TS ? 4 : 0;
}

/** Reassembles PSI sections, which may span packets. */
class SectionAssembler {
    constructor() {
        this.buffer = null;
        this.expected = 0;
    }

    /** @returns {Uint8Array|null} a complete section, if one finished */
    push(data, payloadUnitStart) {
        let at = 0;
        if (payloadUnitStart) {
            // A pointer_field gives the offset to the start of the first section.
            const pointer = data[0];
            at = 1 + pointer;
            if (at >= data.length) return null;
            this.buffer = data.subarray(at);
            // section_length is 12 bits after the 1-byte table id and 4 flag bits.
            if (this.buffer.length < 3) return null;
            this.expected = (((this.buffer[1] & 0x0f) << 8) | this.buffer[2]) + 3;
        } else if (this.buffer) {
            const merged = new Uint8Array(this.buffer.length + data.length);
            merged.set(this.buffer, 0);
            merged.set(data, this.buffer.length);
            this.buffer = merged;
        } else {
            return null;
        }

        if (this.expected > 0 && this.buffer.length >= this.expected) {
            const section = this.buffer.subarray(0, this.expected);
            this.buffer = null;
            this.expected = 0;
            return section;
        }
        return null;
    }
}

/** Parse a Program Association Table, returning the first program's PMT PID. */
function parsePat(section) {
    // table_id(8) section_length(12 with flags) transport_stream_id(16) version(8)
    // section_number(8) last_section_number(8), then 4-byte program entries, then CRC32.
    const end = section.length - 4; // strip CRC32
    for (let at = 8; at + 4 <= end; at += 4) {
        const programNumber = (section[at] << 8) | section[at + 1];
        const pid = ((section[at + 2] & 0x1f) << 8) | section[at + 3];
        // Program 0 is the network information table, not a real program.
        if (programNumber !== 0) return pid;
    }
    return -1;
}

/** Parse a Program Map Table, returning the elementary PID carrying MPEG video. */
function parsePmt(section) {
    const end = section.length - 4;
    if (section.length < 12) return -1;
    const programInfoLength = ((section[10] & 0x0f) << 8) | section[11];
    let at = 12 + programInfoLength;

    let fallback = -1;
    while (at + 5 <= end) {
        const streamType = section[at];
        const pid = ((section[at + 1] & 0x1f) << 8) | section[at + 2];
        const esInfoLength = ((section[at + 3] & 0x0f) << 8) | section[at + 4];

        if (streamType === TS_STREAM_TYPE_MPEG2_VIDEO) return pid;
        if (streamType === TS_STREAM_TYPE_MPEG1_VIDEO && fallback < 0) fallback = pid;

        at += 5 + esInfoLength;
    }
    return fallback;
}

/** Strip a PES header, returning the offset of its payload. */
function pesPayloadOffset(data) {
    if (data.length < 9) return -1;
    if (!(data[0] === 0 && data[1] === 0 && data[2] === 1)) return -1;
    // Only the MPEG-2 PES layout appears in transport streams.
    const headerDataLength = data[8];
    return 9 + headerDataLength;
}

/**
 * Demux a transport stream into its video elementary stream.
 *
 * @param {Uint8Array} data
 * @returns {{video: Uint8Array, pts: Array, stats: object}}
 */
/**
 * First pass: find which PID carries the video.
 *
 * This has to happen before any payload is collected, because a stream is under no
 * obligation to place its program tables at the front. Real captures routinely carry
 * hundreds of video packets before the first PAT, and discarding those loses the sequence
 * header along with them, leaving an elementary stream that begins mid-picture.
 *
 * @returns {number} the elementary PID carrying video, or -1
 */
function findVideoPid(data, layout) {
    const packetSize = layout.packetSize;
    const skip = payloadStartFor(packetSize);

    const patAssembler = new SectionAssembler();
    const pmtAssembler = new SectionAssembler();
    let pmtPid = -1;

    for (let at = layout.offset; at + packetSize <= data.length; at += packetSize) {
        const packet = at + skip;
        if (data[packet] !== TS_SYNC_BYTE) continue;

        const pid = ((data[packet + 1] & 0x1f) << 8) | data[packet + 2];
        if (pid !== PAT_PID && pid !== pmtPid) continue;

        const payloadUnitStart = (data[packet + 1] & 0x40) !== 0;
        const adaptationControl = (data[packet + 3] & 0x30) >> 4;
        if (adaptationControl === 0 || adaptationControl === 2) continue;

        let payload = packet + 4;
        if (adaptationControl === 3) payload += 1 + data[payload];

        const payloadEnd = packet + packetSize - (packetSize === 204 ? 16 : 0);
        if (payload >= payloadEnd) continue;
        const body = data.subarray(payload, payloadEnd);

        if (pid === PAT_PID) {
            const section = patAssembler.push(body, payloadUnitStart);
            if (section) {
                const found = parsePat(section);
                if (found >= 0) pmtPid = found;
            }
        } else {
            const section = pmtAssembler.push(body, payloadUnitStart);
            if (section) {
                const found = parsePmt(section);
                if (found >= 0) return found;
            }
        }
    }
    return -1;
}

export function demuxTransportStream(data, options = {}) {
    const layout = options.layout ?? detectTransportLayout(data, data.length);
    if (!layout) {
        throw new BitstreamError('no transport stream packet alignment found');
    }

    const packetSize = layout.packetSize;
    const skip = payloadStartFor(packetSize);

    // Resolve the video PID up front, so packets preceding the program tables are still
    // collected rather than thrown away.
    const videoPid = findVideoPid(data, layout);

    const chunks = [];
    let videoLength = 0;
    let pending = null;

    const stats = {
        packets: 0,
        videoPackets: 0,
        scrambled: 0,
        discontinuities: 0,
        packetSize,
    };

    for (let at = layout.offset; at + packetSize <= data.length; at += packetSize) {
        const packet = at + skip;
        if (data[packet] !== TS_SYNC_BYTE) {
            // Lost alignment. Hunt for the next sync byte rather than abandoning the file.
            let resync = -1;
            for (let p = packet + 1; p + packetSize <= data.length; p++) {
                if (data[p] === TS_SYNC_BYTE && data[p + packetSize] === TS_SYNC_BYTE) {
                    resync = p;
                    break;
                }
            }
            if (resync < 0) break;
            at = resync - skip;
            stats.discontinuities++;
            continue;
        }
        stats.packets++;

        const payloadUnitStart = (data[packet + 1] & 0x40) !== 0;
        const pid = ((data[packet + 1] & 0x1f) << 8) | data[packet + 2];
        const scrambling = (data[packet + 3] & 0xc0) >> 6;
        const adaptationControl = (data[packet + 3] & 0x30) >> 4;

        if (pid === NULL_PID) continue;
        if (scrambling !== 0) {
            stats.scrambled++;
            continue;
        }

        let payload = packet + 4;
        if (adaptationControl === 0 || adaptationControl === 2) continue; // no payload
        if (adaptationControl === 3) {
            const adaptationLength = data[payload];
            // A length of zero is legal and consumes exactly the length byte itself.
            payload += 1 + adaptationLength;
        }

        const payloadEnd = packet + packetSize - (packetSize === 204 ? 16 : 0);
        if (payload >= payloadEnd) continue;
        const body = data.subarray(payload, payloadEnd);

        if (pid !== videoPid || videoPid < 0) continue;

        stats.videoPackets++;

        if (payloadUnitStart) {
            // A PES packet length of zero is legal for video in a transport stream: the
            // packet simply runs until the next payload_unit_start on this PID. Truncating
            // there would lose the tail of every picture.
            if (pending) {
                chunks.push(pending);
                videoLength += pending.length;
            }
            const offset = pesPayloadOffset(body);
            // A packet flagged as starting a PES packet that does not actually carry a PES
            // header is damaged. Taking its payload anyway splices noise into the
            // elementary stream, so drop it and wait for the next clean start.
            pending = offset < 0 ? null : body.subarray(offset);
        } else if (pending) {
            // Continuation packets before the first PES start belong to a packet whose
            // header we never saw. That data cannot be reassembled, and `pending` being
            // null here is what discards it.
            const merged = new Uint8Array(pending.length + body.length);
            merged.set(pending, 0);
            merged.set(body, pending.length);
            pending = merged;
        }
    }

    if (pending) {
        chunks.push(pending);
        videoLength += pending.length;
    }

    if (videoPid < 0) {
        throw new UnsupportedStreamError(
            'no MPEG-1 or MPEG-2 video stream found in the transport stream program map'
        );
    }
    if (videoLength === 0) {
        throw new BitstreamError('transport stream contained no video payload');
    }

    const assembled = new Uint8Array(videoLength);
    let out = 0;
    for (const chunk of chunks) {
        assembled.set(chunk, out);
        out += chunk.length;
    }

    // Trim to the first sequence header, as the elementary demuxer does.
    //
    // PES packet boundaries do not align with picture boundaries, so a capture that begins
    // mid-group-of-pictures yields a first PES payload that starts mid-picture. That data
    // references a sequence header and reference frames that were never captured, so it is
    // undecodable; keeping it only produces a stream that begins with a partial picture.
    const firstSequenceHeader = findStartCodeWhere(
        assembled,
        0,
        (code) => code === SEQUENCE_HEADER_CODE
    );
    if (firstSequenceHeader < 0) {
        throw new BitstreamError(
            'transport stream video contained no sequence header; nothing decodable'
        );
    }
    stats.trimmedLeadingBytes = firstSequenceHeader;

    return { video: assembled.subarray(firstSequenceHeader), pts: [], stats, videoPid };
}
