// Canvas 2D renderer.
//
// The only renderer in this pass. It converts YUV to RGBA on the CPU and blits the result.
//
// A future WebGL renderer would implement the same interface and take the YUV planes
// directly, skipping convert.js entirely. That is why conversion is a separate step here
// rather than fused into this file.

import { frameToRgba } from './convert.js';

export class Canvas2dRenderer {
    constructor() {
        this.canvas = null;
        this.context = null;
        this.imageData = null;
        this.width = 0;
        this.height = 0;
        /** Offscreen canvas at the video's native size, so scaling stays on the GPU blit. */
        this.source = null;
        this.sourceContext = null;
    }

    static get name() {
        return 'canvas2d';
    }

    /** Always available; there is no capability to probe. */
    static isSupported() {
        return true;
    }

    init(canvas) {
        this.canvas = canvas;
        this.context = canvas.getContext('2d');
        if (!this.context) throw new Error('could not obtain a 2D context');
        return this;
    }

    resize(width, height) {
        if (this.width === width && this.height === height) return;
        this.width = width;
        this.height = height;

        // Draw at native size into an offscreen canvas, then let drawImage scale. Writing
        // scaled pixel data through putImageData is not possible, and doing the scaling in
        // JavaScript would cost far more than the conversion itself.
        const OffscreenCtor = typeof OffscreenCanvas !== 'undefined' ? OffscreenCanvas : null;
        if (OffscreenCtor) {
            this.source = new OffscreenCtor(width, height);
        } else {
            this.source = this.canvas.ownerDocument.createElement('canvas');
            this.source.width = width;
            this.source.height = height;
        }
        this.sourceContext = this.source.getContext('2d');
        this.imageData = this.sourceContext.createImageData(width, height);
    }

    /**
     * Convert and draw a decoded frame.
     * @param {Frame} frame
     * @param {number} width cropped display width
     * @param {number} height cropped display height
     */
    draw(frame, width, height) {
        this.resize(width, height);

        frameToRgba(frame, this.imageData.data, width, height);
        this.sourceContext.putImageData(this.imageData, 0, 0);

        const canvas = this.canvas;
        this.context.drawImage(this.source, 0, 0, width, height, 0, 0, canvas.width, canvas.height);
    }

    dispose() {
        this.canvas = null;
        this.context = null;
        this.imageData = null;
        this.source = null;
        this.sourceContext = null;
    }
}
