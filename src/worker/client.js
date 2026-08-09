// Main-thread side of the worker decoder.
//
// Wraps the Worker in promises and callbacks so callers never touch postMessage. Frames arrive
// through onFrame as they are decoded rather than in a batch at the end, because at HD a group
// of pictures takes long enough that waiting for all of it would stall playback that could
// already have started.
//
// Buffers are handed back to the worker after use. Nothing breaks if a caller forgets, since
// the worker allocates a new one when its pool is empty, but at 3.3 MB a frame the allocation
// churn is worth avoiding.

import { frameFromMessage } from './session.js';

export class WorkerDecoder {
    /**
     * @param {{workerUrl?: string|URL}} [options] where to load the worker from, for bundlers
     *        that rewrite module URLs
     */
    constructor(options = {}) {
        const url = options.workerUrl ?? new URL('./decoder.worker.js', import.meta.url);
        this.worker = new Worker(url, { type: 'module' });
        this.worker.onmessage = (event) => this._receive(event.data);
        this.worker.onerror = (event) => this._failAll(new Error(event.message || 'worker error'));

        this._nextId = 1;
        this._pending = new Map();
        this.info = null;

        /** Called with an Error for each picture the decoder skipped. */
        this.onDecodeError = null;
    }

    /** True when this environment can run the worker at all. */
    static isSupported() {
        return typeof Worker === 'function';
    }

    /**
     * @param {ArrayBuffer|Uint8Array} data the whole file
     * @returns {Promise<object>} stream information
     */
    load(data) {
        // Transfer rather than copy: the file can be tens of megabytes and the main thread has
        // no further use for it once the worker owns the demuxed stream.
        const buffer = data instanceof Uint8Array
            ? (data.byteOffset === 0 && data.byteLength === data.buffer.byteLength
                ? data.buffer
                : data.slice().buffer)
            : data;
        return this._request({ type: 'load', data: buffer }, [buffer]).then((reply) => {
            this.info = reply.info;
            return reply.info;
        });
    }

    /**
     * Decode from a byte offset, delivering frames to `onFrame` as they arrive.
     *
     * The callback belongs to this call rather than to the decoder, because two decodes can
     * legitimately be outstanding at once - a seek arriving while a group is still being
     * decoded is the normal case, not an edge case - and a single shared callback would route
     * one request's frames into the other's collector.
     *
     * @param {{offset?: number, limit?: number, firstDisplayIndex?: number}} request
     * @param {(frame: object) => void} [onFrame]
     * @returns {Promise<number>} how many frames were produced
     */
    decode(request = {}, onFrame) {
        return this._request({ type: 'decode', ...request }, undefined, onFrame).then(
            (reply) => reply.frames
        );
    }

    /** Give a frame's buffer back so the worker can carry the next frame in it. */
    release(frame) {
        if (!frame || !frame.buffer || frame.buffer.byteLength === 0) return;
        this.worker.postMessage({ type: 'recycle', buffer: frame.buffer }, [frame.buffer]);
    }

    async dispose() {
        try {
            await this._request({ type: 'dispose' });
        } catch {
            // Disposing a worker that already failed is not itself a failure.
        }
        this.worker.terminate();
        this._failAll(new Error('decoder disposed'));
    }

    _request(message, transfer, onFrame) {
        const id = this._nextId++;
        return new Promise((resolve, reject) => {
            this._pending.set(id, { resolve, reject, onFrame });
            this.worker.postMessage({ ...message, id }, transfer ?? []);
        });
    }

    _receive(message) {
        switch (message.type) {
            case 'frame': {
                const pending = this._pending.get(message.id);
                if (pending && pending.onFrame) {
                    pending.onFrame(frameFromMessage(message.frame, message.buffer));
                }
                return;
            }
            case 'decodeError': {
                if (this.onDecodeError) {
                    const error = new Error(message.message);
                    error.name = message.name;
                    this.onDecodeError(error);
                }
                return;
            }
            case 'error': {
                const error = new Error(message.message);
                error.name = message.name;
                if (message.detail) error.detail = message.detail;
                if (message.offset !== null) error.offset = message.offset;
                this._settle(message.id, 'reject', error);
                return;
            }
            default:
                this._settle(message.id, 'resolve', message);
        }
    }

    _settle(id, how, value) {
        const pending = this._pending.get(id);
        if (!pending) return;
        this._pending.delete(id);
        pending[how](value);
    }

    _failAll(error) {
        for (const [, pending] of this._pending) pending.reject(error);
        this._pending.clear();
    }
}
