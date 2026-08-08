// MPEG-2 Program Stream demuxer (ISO/IEC 13818-1).
//
// A program stream is a sequence of packs, each holding PES packets. This extracts the
// video elementary stream and discards everything else.
//
// The rule that matters: advance by PES_packet_length, never by scanning for the next
// start code. Non-video PES payloads (audio, private data, padding) contain arbitrary
// bytes, and those bytes routinely look like start codes. Scanning finds them and produces
// a corrupt elementary stream that decodes to nonsense somewhere much later.

import { BitstreamError } from '../errors.js';
import {
    AUDIO_STREAM_ID_MAX,
    AUDIO_STREAM_ID_MIN,
    PACK_START_CODE,
    PADDING_STREAM,
    PRIVATE_STREAM_1,
    PRIVATE_STREAM_2,
    PROGRAM_END_CODE,
    PROGRAM_STREAM_MAP,
    SYSTEM_HEADER_START_CODE,
    VIDEO_STREAM_ID_MAX,
    VIDEO_STREAM_ID_MIN,
} from '../constants.js';
import { findStartCode } from '../bitreader.js';

/** A 33-bit timestamp split across 5 bytes with interleaved marker bits. */
function readTimestamp(data, at) {
    const high = (data[at] >> 1) & 0x07;
    const mid = ((data[at + 1] << 8) | data[at + 2]) >>> 1;
    const low = ((data[at + 3] << 8) | data[at + 4]) >>> 1;
    // Beyond 32 bits, so multiply rather than shift.
    return high * 0x40000000 + mid * 0x8000 + low;
}

function isVideoStreamId(id) {
    return id >= VIDEO_STREAM_ID_MIN && id <= VIDEO_STREAM_ID_MAX;
}

/**
 * Stream ids that carry no PES header extension: their payload starts immediately after
 * the length field.
 */
function hasNoPesHeaderExtension(id) {
    return (
        id === PROGRAM_STREAM_MAP ||
        id === PADDING_STREAM ||
        id === PRIVATE_STREAM_2 ||
        id === 0xf0 || // ECM
        id === 0xf1 || // EMM
        id === 0xff || // program stream directory
        id === 0xf2 || // DSM-CC
        id === 0xf8    // H.222.1 type E
    );
}

/**
 * Parse a PES packet header.
 * @returns {{payloadStart: number, payloadEnd: number, pts: number|null, dts: number|null}}
 */
function parsePesHeader(data, at, packetEnd) {
    let p = at;
    let pts = null;
    let dts = null;

    if (hasNoPesHeaderExtension(data[at - 3])) {
        return { payloadStart: p, payloadEnd: packetEnd, pts, dts };
    }

    if ((data[p] & 0xc0) === 0x80) {
        // MPEG-2 PES: two flag bytes then an explicit header length.
        const ptsDtsFlags = (data[p + 1] >> 6) & 0x03;
        const headerDataLength = data[p + 2];
        const headerStart = p + 3;

        if (ptsDtsFlags === 0x02 || ptsDtsFlags === 0x03) {
            pts = readTimestamp(data, headerStart);
        }
        if (ptsDtsFlags === 0x03) {
            dts = readTimestamp(data, headerStart + 5);
        }
        // Skip exactly headerDataLength bytes. Anything in there we do not read (ESCR,
        // ES rate, trick mode, CRC, extensions) is skipped wholesale by design.
        p = headerStart + headerDataLength;
    } else {
        // MPEG-1 PES: leading 0xFF stuffing, an optional buffer field, then timestamps.
        let guard = 0;
        while (p < packetEnd && data[p] === 0xff && guard++ < 16) p++;

        if (p < packetEnd && (data[p] & 0xc0) === 0x40) {
            p += 2; // STD buffer scale and size
        }
        if (p < packetEnd && (data[p] & 0xf0) === 0x20) {
            pts = readTimestamp(data, p);
            p += 5;
        } else if (p < packetEnd && (data[p] & 0xf0) === 0x30) {
            pts = readTimestamp(data, p);
            dts = readTimestamp(data, p + 5);
            p += 10;
        } else if (p < packetEnd && data[p] === 0x0f) {
            p += 1;
        }
    }

    return { payloadStart: p, payloadEnd: packetEnd, pts, dts };
}

/**
 * Skip a pack_header. MPEG-1 and MPEG-2 pack headers have different layouts and are told
 * apart by the top bits of the byte after the start code.
 * @returns {number} offset just past the pack header
 */
function skipPackHeader(data, at) {
    if ((data[at] & 0xc0) === 0x40) {
        // MPEG-2: 10 fixed bytes, then pack_stuffing_length bytes of stuffing.
        const stuffing = data[at + 9] & 0x07;
        return at + 10 + stuffing;
    }
    if ((data[at] & 0xf0) === 0x20) {
        return at + 8; // MPEG-1: fixed 8 bytes
    }
    throw new BitstreamError('unrecognised pack header layout', at);
}

/**
 * Demux a complete program stream buffer into its video elementary stream.
 *
 * @param {Uint8Array} data
 * @param {{start?: number}} [options]
 * @returns {{video: Uint8Array, pts: Array<{offset:number, pts:number|null, dts:number|null}>,
 *            videoStreamId: number|null, stats: object}}
 */
export function demuxProgramStream(data, options = {}) {
    const start = options.start ?? 0;
    const end = data.length;

    const chunks = [];
    const pts = [];
    let videoLength = 0;
    let videoStreamId = null;

    const stats = { packs: 0, pesPackets: 0, videoPackets: 0, skippedPackets: 0, resyncs: 0 };

    let p = start;

    // Tolerate leading garbage before the first pack.
    if (!(data[p] === 0 && data[p + 1] === 0 && data[p + 2] === 1)) {
        const found = findStartCode(data, p, end);
        if (found < 0) {
            throw new BitstreamError('no start code found; not a program stream', start);
        }
        p = found;
    }

    while (p + 4 <= end) {
        if (!(data[p] === 0 && data[p + 1] === 0 && data[p + 2] === 1)) {
            // Lost alignment. Resync at the next start code rather than giving up: a
            // truncated or lightly damaged file should still yield the frames it has.
            const found = findStartCode(data, p, end);
            if (found < 0) break;
            stats.resyncs++;
            p = found;
            continue;
        }

        const streamId = data[p + 3];
        p += 4;

        if (streamId === PACK_START_CODE) {
            stats.packs++;
            p = skipPackHeader(data, p);
            continue;
        }
        if (streamId === PROGRAM_END_CODE) {
            break;
        }
        if (p + 2 > end) break;

        const packetLength = (data[p] << 8) | data[p + 1];
        p += 2;

        if (
            streamId === SYSTEM_HEADER_START_CODE ||
            streamId === PADDING_STREAM ||
            streamId === PRIVATE_STREAM_1 ||
            streamId === PRIVATE_STREAM_2 ||
            (streamId >= AUDIO_STREAM_ID_MIN && streamId <= AUDIO_STREAM_ID_MAX)
        ) {
            stats.skippedPackets++;
            p += packetLength;
            continue;
        }

        stats.pesPackets++;

        // A zero length means "runs to the next packet". Legal for video in a transport
        // stream and unusual but possible here; fall back to scanning in that case only.
        let packetEnd;
        if (packetLength === 0) {
            const next = findStartCode(data, p, end);
            packetEnd = next < 0 ? end : next;
        } else {
            packetEnd = Math.min(p + packetLength, end);
        }

        if (isVideoStreamId(streamId)) {
            if (videoStreamId === null) videoStreamId = streamId;
            if (streamId === videoStreamId) {
                const header = parsePesHeader(data, p, packetEnd);
                if (header.payloadStart < header.payloadEnd) {
                    if (header.pts !== null) {
                        pts.push({ offset: videoLength, pts: header.pts, dts: header.dts });
                    }
                    const chunk = data.subarray(header.payloadStart, header.payloadEnd);
                    chunks.push(chunk);
                    videoLength += chunk.length;
                    stats.videoPackets++;
                }
            } else {
                stats.skippedPackets++;
            }
        } else {
            stats.skippedPackets++;
        }

        p = packetEnd;
    }

    if (videoLength === 0) {
        throw new BitstreamError('program stream contained no video elementary data', start);
    }

    const video = new Uint8Array(videoLength);
    let at = 0;
    for (const chunk of chunks) {
        video.set(chunk, at);
        at += chunk.length;
    }

    return { video, pts, videoStreamId, stats };
}
