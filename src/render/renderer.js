// Renderer selection.
//
// The interface every renderer implements:
//
//   init(canvas)              bind to a canvas
//   resize(width, height)     called before the first draw and on any size change
//   draw(frame, width, height)
//   dispose()
//
// Only the canvas2d renderer exists in this pass. This indirection is the seam a WebGL
// renderer slots into later without touching the decoder or the player: it would implement
// the same four methods and consume the YUV planes directly instead of going through the
// CPU colour conversion.

import { Canvas2dRenderer } from './canvas2d.js';

/** Renderers in preference order. A GPU renderer would go ahead of canvas2d. */
const RENDERERS = [Canvas2dRenderer];

/**
 * Create the best available renderer bound to a canvas.
 * @param {HTMLCanvasElement} canvas
 * @param {{renderer?: string}} [options] force a specific renderer by name
 */
export function createRenderer(canvas, options = {}) {
    const candidates = options.renderer
        ? RENDERERS.filter((r) => r.name === options.renderer)
        : RENDERERS;

    if (candidates.length === 0) {
        throw new Error(`unknown renderer "${options.renderer}"`);
    }

    for (const Renderer of candidates) {
        if (Renderer.isSupported()) return new Renderer().init(canvas);
    }
    throw new Error('no supported renderer available');
}

export { Canvas2dRenderer };
