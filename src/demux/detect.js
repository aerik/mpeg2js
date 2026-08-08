// Container detection.
//
// Scored rather than short-circuited on a single byte. A transport stream's sync byte
// (0x47) is a perfectly ordinary byte to find at offset 0 of an elementary stream, and a
// program stream can begin with leading garbage. Testing one byte gets this wrong on real
// files, so each candidate is scored over a window and the best is chosen.

import {
    PACK_START_CODE,
    SEQUENCE_HEADER_CODE,
    TS_PACKET_SIZE,
    TS_PACKET_SIZE_M2TS,
    TS_PACKET_SIZE_RS,
    TS_SYNC_BYTE,
} from '../constants.js';
import { findStartCode } from '../bitreader.js';

export const CONTAINER_ELEMENTARY = 'elementary';
export const CONTAINER_PROGRAM = 'program';
export const CONTAINER_TRANSPORT = 'transport';
export const CONTAINER_UNKNOWN = 'unknown';

/** How much of the stream to consider. Enough for many TS packets without scanning a whole file. */
const WINDOW = 64 * 1024;

/** Transport packet sizes to try, in order of how common they are. */
const TS_SIZES = [TS_PACKET_SIZE, TS_PACKET_SIZE_M2TS, TS_PACKET_SIZE_RS];

/**
 * Score a transport stream hypothesis: how consistently does a sync byte appear every
 * `packetSize` bytes, starting at `offset`?
 */
function scoreTransport(data, offset, packetSize, limit) {
    let hits = 0;
    let tried = 0;
    for (let p = offset; p + 1 <= limit; p += packetSize) {
        tried++;
        if (data[p] === TS_SYNC_BYTE) hits++;
        else break; // A single miss breaks the lock; a real TS is exact.
        if (tried >= 32) break;
    }
    return { hits, tried };
}

/**
 * Find the transport stream packet size and byte offset of the first packet, or null.
 * Leading garbage before the first full packet is common in captures, so the search covers
 * a range of starting offsets rather than assuming zero.
 */
export function detectTransportLayout(data, limit = Math.min(data.length, WINDOW)) {
    let best = null;
    for (const packetSize of TS_SIZES) {
        // A packet must start within the first packetSize bytes if the stream is aligned
        // at all, so there is no need to search further than one packet in.
        for (let offset = 0; offset < packetSize && offset < limit; offset++) {
            if (data[offset] !== TS_SYNC_BYTE) continue;
            const { hits } = scoreTransport(data, offset, packetSize, limit);
            // Require several consecutive hits: one stray 0x47 proves nothing.
            if (hits >= 4 && (!best || hits > best.hits)) {
                best = { packetSize, offset, hits };
            }
        }
        if (best && best.hits >= 32) break;
    }
    return best;
}

/**
 * Identify the container.
 * @returns {{container: string, offset: number, packetSize?: number, confidence: string}}
 */
export function detectContainer(data) {
    const limit = Math.min(data.length, WINDOW);

    // Transport first: its structure is the most distinctive, and a TS payload legitimately
    // contains the start codes the other two are identified by, so testing those first
    // would misidentify it.
    const ts = detectTransportLayout(data, limit);
    if (ts && ts.hits >= 8) {
        return {
            container: CONTAINER_TRANSPORT,
            offset: ts.offset,
            packetSize: ts.packetSize,
            confidence: ts.hits >= 32 ? 'high' : 'medium',
        };
    }

    // Program stream: a pack header, normally at the very start.
    const pack = findStartCode(data, 0, limit);
    if (pack >= 0 && data[pack + 3] === PACK_START_CODE) {
        return { container: CONTAINER_PROGRAM, offset: pack, confidence: 'high' };
    }

    // Elementary stream: a sequence header. Leading garbage is tolerated.
    let at = 0;
    for (let guard = 0; guard < 64; guard++) {
        const found = findStartCode(data, at, limit);
        if (found < 0) break;
        const code = data[found + 3];
        if (code === SEQUENCE_HEADER_CODE) {
            return { container: CONTAINER_ELEMENTARY, offset: found, confidence: 'high' };
        }
        if (code === PACK_START_CODE) {
            return { container: CONTAINER_PROGRAM, offset: found, confidence: 'medium' };
        }
        at = found + 3;
    }

    // A weaker transport match is still better than nothing if we got this far.
    if (ts) {
        return {
            container: CONTAINER_TRANSPORT,
            offset: ts.offset,
            packetSize: ts.packetSize,
            confidence: 'low',
        };
    }

    return { container: CONTAINER_UNKNOWN, offset: 0, confidence: 'none' };
}
