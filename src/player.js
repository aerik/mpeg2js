// Player: streaming playback plus random access by frame index.
//
// Two access patterns, both served from one decoded-GOP cache:
//
//   player.play()                    sequential playback
//   await player.renderFrame(n, cv)  draw frame n, resolving once it is on the canvas
//
// MPEG-2 has no per-frame random access. Reaching frame n means decoding from the nearest
// preceding entry point, so a whole group of pictures is decoded and cached at once. Random
// access within that group is then free, and ascending sequential access decodes each group
// exactly once, which keeps a full export linear rather than quadratic.
//
// Three consequences of decoding in group-sized batches, all of them visible during playback
// and none of them a fault:
//
//  1. The cache holds ONE group. Every decode clears it first, so there is no history and
//     crossing a group boundary in either direction costs a full group decode, roughly 150 ms
//     at standard definition and 550 ms at 1080i. Stepping back one frame over a boundary
//     re-decodes twelve.
//  2. Playback is driven by the wall clock, not by how fast frames arrive. _tick asks for the
//     frame that SHOULD be showing by now, so a decoder that cannot keep up drops frames
//     rather than running slow. That is the right behaviour for a video player and it is why
//     sub-real-time content looks jumpy rather than merely slow.
//  3. Nothing is decoded ahead. prefetch runs when a frame is actually wanted, so a group
//     boundary always costs full price instead of being hidden behind the frames before it.
//     The decode-ahead ring buffer in the original design was never built; a caller that wants
//     smooth playback of HD should cache frames itself (see the note on frame lifetime below).
//
// FRAME LIFETIME. Frames handed out by getFrame are borrowed, never owned. On the main thread
// they come from a FramePool and are recycled by the next group decode; with a worker they are
// transferred buffers, and _clearCache hands them back, which DETACHES them. Either way a
// reference kept across a group boundary silently turns into another frame's pixels or into a
// zero-length buffer. Copy the planes out, or convert to RGBA or an encoded still, before
// keeping anything.

import { openStream } from './source.js';
import { Mpeg2Decoder } from './decoder.js';
import { createRenderer } from './render/renderer.js';
import { WorkerDecoder } from './worker/client.js';

export class Mpeg2Player {
    /**
     * @param {HTMLCanvasElement} canvas
     * @param {{loop?: boolean, renderer?: string, autoSize?: boolean, useWorker?: boolean}}
     *        [options]
     */
    constructor(canvas, options = {}) {
        this.canvas = canvas;
        this.options = options;
        this.loop = options.loop ?? false;
        /** Resize the canvas to the video's dimensions on load. */
        this.autoSize = options.autoSize ?? true;
        /**
         * Decode off the main thread.
         *
         * Off by default, because it changes the timing contract: getFrame stays synchronous
         * and so can only return what is already cached, and callers reach anything else
         * through prefetch or renderFrame. Worth it at HD, where decoding one group on the
         * main thread blocks the page for around half a second.
         */
        this.useWorker = options.useWorker ?? false;
        this.worker = null;

        this.renderer = null;
        this.index = null;
        this.video = null;
        this.sequence = null;

        this.currentFrame = 0;
        this.playing = false;

        this.onFrameRendered = null;
        this.onEnded = null;
        this.onError = null;

        // Frames of the most recently decoded group, keyed by display index.
        this._cache = new Map();
        this._cacheEntryPoint = -1;
        /** Serialises worker decodes, which all write into the one cache. */
        this._queue = Promise.resolve();

        this._rafHandle = null;
        this._playStart = 0;
        this._playStartFrame = 0;
    }

    /**
     * @param {ArrayBuffer|Uint8Array|string} source bytes, or a URL to fetch
     */
    async load(source) {
        let data;
        if (typeof source === 'string') {
            const response = await fetch(source);
            if (!response.ok) throw new Error(`failed to fetch ${source}: HTTP ${response.status}`);
            data = new Uint8Array(await response.arrayBuffer());
        } else {
            data = source instanceof Uint8Array ? source : new Uint8Array(source);
        }

        const stream = openStream(data);
        this.video = stream.video;
        this.index = stream.index;
        this.sequence = stream.index.sequence;
        this.container = stream.container;

        this._clearCache();
        this.currentFrame = 0;

        if (this.useWorker && WorkerDecoder.isSupported()) {
            this.worker = new WorkerDecoder(this.options);
            this.worker.onDecodeError = (error) => {
                if (this.onError) this.onError(error);
            };
            // The worker gets its own copy of the bytes. The index was already built here and
            // the player needs it synchronously for entry point selection, so both sides hold
            // the stream; the duplicate is the compressed input, not decoded frames.
            await this.worker.load(data.slice());
        } else if (this.useWorker) {
            this.useWorker = false;
        }

        if (this.canvas) {
            if (this.autoSize) {
                this.canvas.width = this.width;
                this.canvas.height = this.height;
            }
            this.renderer = createRenderer(this.canvas, this.options);
        }
        return this;
    }

    get width() {
        return this.sequence ? this.sequence.width : 0;
    }

    get height() {
        return this.sequence ? this.sequence.height : 0;
    }

    /** Frames available for display. Comes from the decoder's own count. */
    get frameCount() {
        return this.index ? this.index.frameCount : 0;
    }

    get frameRate() {
        return this.sequence ? this.sequence.frameRate : 0;
    }

    /**
     * Decode and draw one frame.
     *
     * @param {number} displayIndex
     * @param {HTMLCanvasElement} [canvas] draw somewhere other than the player's canvas
     * @returns {Promise<void>} resolves once the frame has been drawn
     */
    async renderFrame(displayIndex, canvas) {
        if (this.worker) await this.prefetch(displayIndex);
        const frame = this.getFrame(displayIndex);
        if (!frame) throw new RangeError(`frame ${displayIndex} is out of range`);

        const target = canvas ?? this.canvas;
        if (!target) throw new Error('no canvas to draw on');

        let renderer = this.renderer;
        if (canvas && canvas !== this.canvas) {
            // A one-off target, for example when exporting to an offscreen canvas.
            renderer = createRenderer(canvas, this.options);
        }
        renderer.draw(frame, this.width, this.height);

        this.currentFrame = displayIndex;
        if (this.onFrameRendered) this.onFrameRendered(displayIndex, frame);
    }

    /**
     * Decode a frame without drawing it. Useful for pixel access and tests.
     * @returns {Frame|null}
     */
    getFrame(displayIndex) {
        if (!this.index) throw new Error('no stream loaded');
        if (displayIndex < 0 || displayIndex >= this.frameCount) return null;

        if (this._cache.has(displayIndex)) return this._cache.get(displayIndex);

        // With a worker there is nothing sensible to do synchronously: the frame is on the
        // other thread. Returning null keeps this method honest rather than blocking, and
        // prefetch or renderFrame is how a caller gets the frame it wants.
        if (this.worker) return null;

        this._decodeGroupContaining(displayIndex);
        return this._cache.get(displayIndex) ?? null;
    }

    /**
     * Make sure a frame is in the cache, decoding it off-thread if a worker is in use.
     *
     * Safe to call for a frame that is already cached, and safe to call repeatedly while a
     * decode is in flight: calls queue behind each other and each re-checks the cache when its
     * turn comes, so a group already decoded by an earlier call is not decoded again.
     *
     * Requests are served in order rather than coalesced, so dragging a scrub bar faster than
     * the decoder can follow builds a backlog and the picture lags behind the handle before
     * catching up. Correct, but not the nicest behaviour; coalescing to the newest request
     * would be the fix.
     *
     * @returns {Promise<boolean>} whether the frame ended up available
     */
    async prefetch(displayIndex) {
        if (!this.index) throw new Error('no stream loaded');
        if (displayIndex < 0 || displayIndex >= this.frameCount) return false;
        if (this._cache.has(displayIndex)) return true;
        if (!this.worker) return this.getFrame(displayIndex) !== null;

        // Decodes are serialised rather than run concurrently. They all write into one cache,
        // so two groups in flight at once interleave into it and the loser's frames are
        // dropped, which surfaced as "frame N is out of range" from renderFrame when a user
        // dragged the scrub bar. Dragging a scrub bar is the normal case, not an edge case.
        const run = async () => {
            // The queue may have filled the cache while this call was waiting its turn.
            if (this._cache.has(displayIndex)) return true;
            const group = this._groupContaining(displayIndex);
            if (this._cacheEntryPoint !== group.byteOffset) {
                await this._decodeGroupInWorker(group);
            }
            return this._cache.has(displayIndex);
        };

        const chained = this._queue.then(run, run);
        // Keep the chain alive whatever happens, or one failed decode stalls every later one.
        this._queue = chained.then(
            () => {},
            () => {}
        );
        return chained;
    }

    async _decodeGroupInWorker(group) {
        const pending = new Map();
        let emitted = 0;

        await this.worker.decode({ offset: group.byteOffset, limit: group.count }, (frame) => {
            pending.set(group.displayIndex + emitted, frame);
            emitted++;
        });

        // Swap the cache only once the group is complete, so a failed decode leaves the
        // previous group intact rather than a half-filled one.
        this._clearCache();
        this._cacheEntryPoint = group.byteOffset;
        for (const [index, frame] of pending) this._cache.set(index, frame);
    }

    /** Release worker-owned buffers before dropping the frames that hold them. */
    _clearCache() {
        if (this.worker) {
            for (const frame of this._cache.values()) this.worker.release(frame);
        }
        this._cache.clear();
        this._cacheEntryPoint = -1;
    }

    /**
     * Entry points as {byteOffset, displayIndex} of each I frame, in display order.
     *
     * Built once and cached. Decoding from an entry point produces frames in display order
     * beginning with that I frame, so the display index of the I frame is what anchors the
     * mapping from emission order to display index.
     */
    _entryPointList() {
        if (this._entryPoints) return this._entryPoints;

        const frames = this.index.frames;
        this._entryPoints = this.index.entryPoints
            .map((entry) => ({
                byteOffset: entry.offset,
                displayIndex: frames[entry.frameIndex].displayIndex,
            }))
            .sort((a, b) => a.displayIndex - b.displayIndex);

        // Streams can begin with pictures that precede any I frame in display order; make
        // sure index 0 is always reachable.
        if (this._entryPoints.length === 0 || this._entryPoints[0].displayIndex > 0) {
            this._entryPoints.unshift({ byteOffset: 0, displayIndex: 0 });
        }
        return this._entryPoints;
    }

    /**
     * Which group of pictures to decode to reach `displayIndex`, and how much of it.
     *
     * Decoding starts at the latest entry point that is not after the target in DISPLAY
     * order. That distinction matters: with an open group of pictures, the B pictures at
     * the head of a group display before that group's I frame, so they are produced by
     * decoding the PREVIOUS entry point, not their own.
     *
     * Frames then arrive in display order starting at the entry point's I frame, so
     * emission order maps onto display indices by simple counting from there. Both the
     * main-thread and worker paths use this, so that rule has one home.
     */
    _groupContaining(displayIndex) {
        const entries = this._entryPointList();

        let chosen = entries[0];
        for (const entry of entries) {
            if (entry.displayIndex <= displayIndex) chosen = entry;
            else break;
        }

        // The group runs until the next entry point begins, in display order.
        const next = entries.find((e) => e.displayIndex > chosen.displayIndex);
        const endDisplayIndex = next ? next.displayIndex : this.frameCount;

        return {
            byteOffset: chosen.byteOffset,
            displayIndex: chosen.displayIndex,
            count: Math.max(1, endDisplayIndex - chosen.displayIndex),
        };
    }

    /** Decode the group containing `displayIndex` into the cache, on this thread. */
    _decodeGroupContaining(displayIndex) {
        const chosen = this._groupContaining(displayIndex);
        const count = chosen.count;

        this._clearCache();
        this._cacheEntryPoint = chosen.byteOffset;

        let emitted = 0;
        const decoder = new Mpeg2Decoder({
            onError: this.onError ?? null,
            onFrame: (frame) => {
                this._cache.set(chosen.displayIndex + emitted, frame);
                emitted++;
            },
        });

        decoder.decode(this.video.subarray(chosen.byteOffset), { limit: count });
    }

    // ---------------------------------------------------------------------------------
    // Playback
    // ---------------------------------------------------------------------------------

    play() {
        if (this.playing || !this.index) return;
        this.playing = true;
        this._playStart = now();
        this._playStartFrame = this.currentFrame;
        this._tick();
    }

    pause() {
        this.playing = false;
        if (this._rafHandle !== null) {
            cancelAnimationFrame(this._rafHandle);
            this._rafHandle = null;
        }
    }

    async stepForward() {
        this.pause();
        if (this.currentFrame + 1 < this.frameCount) {
            await this.renderFrame(this.currentFrame + 1);
        }
    }

    async stepBackward() {
        this.pause();
        if (this.currentFrame > 0) {
            await this.renderFrame(this.currentFrame - 1);
        }
    }

    async seek(displayIndex) {
        await this.renderFrame(Math.max(0, Math.min(displayIndex, this.frameCount - 1)));
    }

    _tick() {
        if (!this.playing) return;

        const elapsed = (now() - this._playStart) / 1000;
        const rate = this.frameRate || 25;
        let wanted = this._playStartFrame + Math.floor(elapsed * rate);

        if (wanted >= this.frameCount) {
            if (this.loop) {
                this._playStart = now();
                this._playStartFrame = 0;
                wanted = 0;
            } else {
                this.playing = false;
                if (this.onEnded) this.onEnded();
                return;
            }
        }

        if (wanted !== this.currentFrame) {
            try {
                const frame = this.getFrame(wanted);
                if (frame) {
                    this.renderer.draw(frame, this.width, this.height);
                    this.currentFrame = wanted;
                    if (this.onFrameRendered) this.onFrameRendered(wanted, frame);
                } else if (this.worker) {
                    // Not decoded yet. Ask for it and keep the previous frame on screen
                    // rather than waiting, which is the entire point of the worker: playback
                    // that cannot keep up should fall behind, not freeze the page.
                    this.prefetch(wanted).catch((error) => {
                        if (this.onError) this.onError(error);
                    });
                }
            } catch (error) {
                this.playing = false;
                if (this.onError) this.onError(error);
                return;
            }
        }

        this._rafHandle = requestAnimationFrame(() => this._tick());
    }

    dispose() {
        this.pause();
        if (this.renderer) this.renderer.dispose();
        this.renderer = null;
        this._clearCache();
        if (this.worker) {
            this.worker.dispose();
            this.worker = null;
        }
    }
}

function now() {
    return typeof performance !== 'undefined' ? performance.now() : Date.now();
}
