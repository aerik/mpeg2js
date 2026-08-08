// Turns an arbitrary buffer of MPEG-2 bytes into an indexed video elementary stream.
//
// This is the single entry point that hides which container the bytes arrived in. Nothing
// downstream of here knows or cares whether the source was an elementary stream, a program
// stream, or a transport stream.

import { UnsupportedStreamError } from './errors.js';
import {
    CONTAINER_ELEMENTARY,
    CONTAINER_PROGRAM,
    CONTAINER_TRANSPORT,
    CONTAINER_UNKNOWN,
    detectContainer,
} from './demux/detect.js';
import { demuxElementaryStream } from './demux/elementary.js';
import { demuxProgramStream } from './demux/program.js';
import { demuxTransportStream } from './demux/transport.js';
import { indexStream } from './gop-index.js';

/**
 * @param {Uint8Array|ArrayBuffer} input
 * @param {{container?: string, validate?: boolean, index?: boolean}} [options]
 */
export function openStream(input, options = {}) {
    const data = input instanceof Uint8Array ? input : new Uint8Array(input);
    if (data.length === 0) {
        throw new UnsupportedStreamError('empty input');
    }

    const detected = options.container
        ? { container: options.container, offset: 0, confidence: 'forced' }
        : detectContainer(data);

    let demuxed;
    switch (detected.container) {
        case CONTAINER_PROGRAM:
            demuxed = demuxProgramStream(data, { start: detected.offset });
            break;
        case CONTAINER_ELEMENTARY:
            demuxed = demuxElementaryStream(data.subarray(detected.offset));
            break;
        case CONTAINER_TRANSPORT:
            demuxed = demuxTransportStream(data, {
                layout: { packetSize: detected.packetSize, offset: detected.offset },
            });
            break;
        case CONTAINER_UNKNOWN:
        default:
            throw new UnsupportedStreamError(
                'could not identify the container; expected an MPEG-2 elementary, program ' +
                'or transport stream',
                0,
                { reason: 'container', container: CONTAINER_UNKNOWN }
            );
    }

    const result = {
        container: detected.container,
        containerConfidence: detected.confidence,
        video: demuxed.video,
        pts: demuxed.pts,
        demuxStats: demuxed.stats,
        index: null,
    };

    if (options.index !== false) {
        result.index = indexStream(demuxed.video, { validate: options.validate });
    }
    return result;
}
