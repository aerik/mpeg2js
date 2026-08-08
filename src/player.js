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

import { openStream } from './source.js';
import { Mpeg2Decoder } from './decoder.js';
import { createRenderer } from './render/renderer.js';

export class Mpeg2Player {
    /**
     * @param {HTMLCanvasElement} canvas
     * @param {{loop?: boolean, renderer?: string, autoSize?: boolean}} [options]
     */
    constructor(canvas, options = {}) {
        this.canvas = canvas;
        this.options = options;
        this.loop = options.loop ?? false;
        /** Resize the canvas to the video's dimensions on load. */
        this.autoSize = options.autoSize ?? true;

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

        this._cache.clear();
        this._cacheEntryPoint = -1;
        this.currentFrame = 0;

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

        this._decodeGroupContaining(displayIndex);
        return this._cache.get(displayIndex) ?? null;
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
     * Decode the group of pictures containing `displayIndex` into the cache.
     *
     * Decoding starts at the latest entry point that is not after the target in DISPLAY
     * order. That distinction matters: with an open group of pictures, the B pictures at
     * the head of a group display before that group's I frame, so they are produced by
     * decoding the PREVIOUS entry point, not their own.
     *
     * Frames then arrive in display order starting at the entry point's I frame, so
     * emission order maps onto display indices by simple counting from there.
     */
    _decodeGroupContaining(displayIndex) {
        const entries = this._entryPointList();

        let chosen = entries[0];
        for (const entry of entries) {
            if (entry.displayIndex <= displayIndex) chosen = entry;
            else break;
        }

        // The group runs until the next entry point begins, in display order.
        const next = entries.find((e) => e.displayIndex > chosen.displayIndex);
        const endDisplayIndex = next ? next.displayIndex : this.frameCount;
        const count = Math.max(1, endDisplayIndex - chosen.displayIndex);

        this._cache.clear();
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
        this._cache.clear();
    }
}

function now() {
    return typeof performance !== 'undefined' ? performance.now() : Date.now();
}
