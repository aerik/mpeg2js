// Elementary stream "demuxer".
//
// There is no container to strip, so this only trims leading bytes before the first
// sequence header. Captures and conformance clips often begin mid-stream, and starting a
// parse on a partial header wastes an error on something recoverable.

import { BitstreamError } from '../errors.js';
import { findStartCodeWhere } from '../bitreader.js';
import { SEQUENCE_HEADER_CODE } from '../constants.js';

/**
 * @param {Uint8Array} data
 * @returns {{video: Uint8Array, pts: Array, stats: object}}
 */
export function demuxElementaryStream(data) {
    const first = findStartCodeWhere(data, 0, (code) => code === SEQUENCE_HEADER_CODE);
    if (first < 0) {
        throw new BitstreamError('no sequence header found in elementary stream');
    }
    return {
        video: first === 0 ? data : data.subarray(first),
        pts: [],
        stats: { skippedLeadingBytes: first },
    };
}
