// The worker's decoding logic, with no Worker in sight.
//
// Everything the worker does lives here as a plain class that takes a `post` callback, so the
// whole protocol can be driven and asserted from Node without spawning anything. The worker
// shell in decoder.worker.js is then four lines of message plumbing, which is the part that
// cannot be tested here and so is kept too small to hold a bug.
//
// Why a worker at all: colour conversion and decoding together run slower than real time at
// HD, so on the main thread they block the page outright. Moving them off it does not make
// the decoder faster, but it keeps the UI alive and lets the player decode ahead of playback
// rather than in lockstep with it.

import { openStream } from '../source.js';
import { Mpeg2Decoder } from '../decoder.js';
import { Mpeg2Error } from '../errors.js';

/**
 * A frame crossing the thread boundary.
 *
 * The decoder's own frame buffers cannot be transferred: a frame handed to onFrame is very
 * often still a reference for pictures not yet decoded, and transferring detaches it out from
 * under the decoder. So frames are copied into buffers this class owns and recycles, and it is
 * the copy that gets transferred. The copy costs about 3.3 MB memcpy at 1080p, roughly a
 * twentieth of what decoding that frame cost, which is the cheap side of the trade.
 */
function describeFrame(frame, displayIndex) {
    return {
        displayIndex,
        pictureCodingType: frame.pictureCodingType,
        codedWidth: frame.codedWidth,
        codedHeight: frame.codedHeight,
        lumaStride: frame.lumaStride,
        lumaHeight: frame.lumaHeight,
        chromaStride: frame.chromaStride,
        chromaHeight: frame.chromaHeight,
        lumaOrigin: frame.lumaOrigin,
        chromaOrigin: frame.chromaOrigin,
        lumaLength: frame.y.length,
        chromaLength: frame.cb.length,
    };
}

export class DecoderSession {
    /**
     * @param {(message: object, transfer?: ArrayBuffer[]) => void} post
     */
    constructor(post) {
        this.post = post;
        this.video = null;
        this.index = null;
        this.sequence = null;
        this.container = null;
        /** Buffers returned by the main thread, ready to carry another frame out. */
        this._spare = [];
        this._frameBytes = 0;
    }

    handle(message) {
        try {
            switch (message.type) {
                case 'load':
                    return this._load(message);
                case 'decode':
                    return this._decode(message);
                case 'recycle':
                    return this._recycle(message);
                case 'dispose':
                    return this._dispose();
                default:
                    throw new Error(`unknown message type "${message.type}"`);
            }
        } catch (error) {
            this.post({
                type: 'error',
                id: message.id ?? null,
                name: error.name,
                message: error.message,
                detail: error instanceof Mpeg2Error ? error.detail ?? null : null,
                offset: error instanceof Mpeg2Error ? error.offset ?? null : null,
            });
            return false;
        }
    }

    _load(message) {
        const stream = openStream(new Uint8Array(message.data));
        this.video = stream.video;
        this.index = stream.index;
        this.sequence = stream.index.sequence;
        this.container = stream.container;
        this._spare.length = 0;

        this.post({
            type: 'loaded',
            id: message.id,
            info: {
                width: this.sequence.width,
                height: this.sequence.height,
                frameRate: this.sequence.frameRate,
                frameCount: this.index.frameCount,
                container: stream.container,
                profile: this.sequence.profileName,
                level: this.sequence.levelName,
            },
        });
        return true;
    }

    /**
     * Decode from a byte offset and post frames as they are produced.
     *
     * The caller decides the offset and how many frames it wants, because entry point
     * selection is display-order reasoning that the player already owns and duplicating it
     * here would give two places to get the leading B picture rule wrong.
     */
    _decode(message) {
        if (!this.video) throw new Error('decode before load');

        const { id, offset = 0, limit, firstDisplayIndex = 0 } = message;
        let emitted = 0;

        const decoder = new Mpeg2Decoder({
            onFrame: (frame) => {
                const copy = this._copyOut(frame);
                this.post(
                    {
                        type: 'frame',
                        id,
                        frame: describeFrame(frame, firstDisplayIndex + emitted),
                        buffer: copy,
                    },
                    [copy]
                );
                emitted++;
            },
            onError: (error) => {
                this.post({
                    type: 'decodeError',
                    id,
                    name: error.name,
                    message: error.message,
                });
            },
        });

        // decode() finishes with its own flush, so there is no second one here. That flush can
        // emit one frame beyond `limit`, which is deliberate and matches the main-thread path:
        // the extra frame is the next group's first in display order, so caching it under
        // firstDisplayIndex + limit is correct rather than off by one.
        decoder.decode(this.video.subarray(offset), limit === undefined ? {} : { limit });

        this.post({ type: 'decoded', id, frames: emitted });
        return true;
    }

    /** Copy a frame into a transferable buffer, reusing one the main thread handed back. */
    _copyOut(frame) {
        const bytes = frame.buffer.byteLength;
        if (bytes !== this._frameBytes) {
            // Frame geometry changed, so pooled buffers are the wrong size now.
            this._spare.length = 0;
            this._frameBytes = bytes;
        }
        const buffer = this._spare.pop() ?? new ArrayBuffer(bytes);
        new Uint8Array(buffer).set(new Uint8Array(frame.buffer));
        return buffer;
    }

    _recycle(message) {
        // A buffer the main thread has finished drawing. Detached buffers are dropped rather
        // than pooled, since transferring one twice is a silent source of zero-filled frames.
        const buffer = message.buffer;
        if (buffer && buffer.byteLength === this._frameBytes && this._spare.length < 8) {
            this._spare.push(buffer);
        }
        return true;
    }

    _dispose() {
        this.video = null;
        this.index = null;
        this.sequence = null;
        this._spare.length = 0;
        this.post({ type: 'disposed' });
        return true;
    }
}

/**
 * Rebuild a frame-shaped object on the receiving side.
 *
 * The result carries the same field names a decoded Frame does, so frameToRgba and the
 * renderers work on it unchanged and neither has to learn that a worker exists.
 */
export function frameFromMessage(descriptor, buffer) {
    const y = new Uint8Array(buffer, 0, descriptor.lumaLength);
    const cb = new Uint8Array(buffer, descriptor.lumaLength, descriptor.chromaLength);
    const cr = new Uint8Array(
        buffer,
        descriptor.lumaLength + descriptor.chromaLength,
        descriptor.chromaLength
    );
    return { ...descriptor, buffer, y, cb, cr };
}
