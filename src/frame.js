// Decoded frame buffers and the pool that recycles them.
//
// One ArrayBuffer holds all three planes. That is deliberate: it makes a frame a single
// transferable object, so handing one to the main thread from a worker costs one postMessage
// with one transfer rather than three.
//
// Planes carry a border on all four sides. Motion vectors are allowed to point outside the
// picture, and replicating the edges once per frame is both cheaper and less error-prone
// than clamping coordinates on every pixel access in the interpolation loops.

/** Border in luma samples on each side. Sized to cover the largest legal vector overhang. */
export const LUMA_BORDER = 32;
/** Chroma is half resolution in both directions at 4:2:0. */
export const CHROMA_BORDER = LUMA_BORDER >> 1;

export class Frame {
    /**
     * @param {number} mbWidth macroblocks per row
     * @param {number} mbHeight macroblock rows in a full frame
     */
    constructor(mbWidth, mbHeight) {
        this.mbWidth = mbWidth;
        this.mbHeight = mbHeight;

        this.codedWidth = mbWidth * 16;
        this.codedHeight = mbHeight * 16;

        this.lumaStride = this.codedWidth + LUMA_BORDER * 2;
        this.lumaHeight = this.codedHeight + LUMA_BORDER * 2;
        this.chromaStride = this.lumaStride >> 1;
        this.chromaHeight = this.lumaHeight >> 1;

        const lumaSize = this.lumaStride * this.lumaHeight;
        const chromaSize = this.chromaStride * this.chromaHeight;

        this.buffer = new ArrayBuffer(lumaSize + chromaSize * 2);
        this.y = new Uint8Array(this.buffer, 0, lumaSize);
        this.cb = new Uint8Array(this.buffer, lumaSize, chromaSize);
        this.cr = new Uint8Array(this.buffer, lumaSize + chromaSize, chromaSize);

        // Offset of picture sample (0,0) within each plane, skipping the border.
        this.lumaOrigin = LUMA_BORDER * this.lumaStride + LUMA_BORDER;
        this.chromaOrigin = CHROMA_BORDER * this.chromaStride + CHROMA_BORDER;

        // Set by the decoder as the frame is produced.
        this.pictureCodingType = 0;
        this.temporalReference = 0;
        this.pts = null;
        this.displayIndex = -1;
        /** Which fields have been decoded into this frame, for field pairing. */
        this.fieldsDecoded = 0;
    }

    /** Byte offset of luma sample (x, y). */
    lumaOffset(x, y) {
        return this.lumaOrigin + y * this.lumaStride + x;
    }

    /** Byte offset of chroma sample (x, y), in chroma coordinates. */
    chromaOffset(x, y) {
        return this.chromaOrigin + y * this.chromaStride + x;
    }

    /** Fill the whole frame with mid grey. Used when a reference is missing. */
    clearToGrey() {
        this.y.fill(128);
        this.cb.fill(128);
        this.cr.fill(128);
    }

    /**
     * Replicate edge samples outward into the border.
     *
     * Must run after a frame is fully decoded and before it is used as a reference. With
     * field pictures the first field has to be padded as soon as it completes, because the
     * second field of the same frame may reference it.
     */
    padBorders() {
        padPlane(this.y, this.lumaStride, this.lumaHeight, LUMA_BORDER, this.codedWidth, this.codedHeight);
        padPlane(
            this.cb,
            this.chromaStride,
            this.chromaHeight,
            CHROMA_BORDER,
            this.codedWidth >> 1,
            this.codedHeight >> 1
        );
        padPlane(
            this.cr,
            this.chromaStride,
            this.chromaHeight,
            CHROMA_BORDER,
            this.codedWidth >> 1,
            this.codedHeight >> 1
        );
    }

    reset() {
        this.pictureCodingType = 0;
        this.temporalReference = 0;
        this.pts = null;
        this.displayIndex = -1;
        this.fieldsDecoded = 0;
    }
}

function padPlane(plane, stride, height, border, width, pictureHeight) {
    const origin = border * stride + border;

    // Left and right edges.
    for (let y = 0; y < pictureHeight; y++) {
        const row = origin + y * stride;
        const left = plane[row];
        const right = plane[row + width - 1];
        for (let i = 1; i <= border; i++) {
            plane[row - i] = left;
            plane[row + width - 1 + i] = right;
        }
    }

    // Top and bottom, copying whole rows now that the sides are filled.
    const firstRow = origin - border;
    const lastRow = origin + (pictureHeight - 1) * stride - border;
    const rowLength = width + border * 2;
    for (let i = 1; i <= border; i++) {
        plane.copyWithin(firstRow - i * stride, firstRow, firstRow + rowLength);
        plane.copyWithin(lastRow + i * stride, lastRow, lastRow + rowLength);
    }
}

/**
 * Recycles frames so steady-state decoding allocates nothing.
 *
 * Frames are refcounted rather than owned outright, because a frame can be simultaneously
 * a reference for future pictures and queued for display.
 */
export class FramePool {
    constructor(mbWidth, mbHeight) {
        this.mbWidth = mbWidth;
        this.mbHeight = mbHeight;
        this.free = [];
        this.allocated = 0;
    }

    acquire() {
        const frame = this.free.pop() ?? this._allocate();
        frame.reset();
        frame.refCount = 1;
        return frame;
    }

    _allocate() {
        this.allocated++;
        const frame = new Frame(this.mbWidth, this.mbHeight);
        frame.pool = this;
        frame.refCount = 0;
        return frame;
    }

    release(frame) {
        if (!frame) return;
        if (--frame.refCount <= 0) {
            frame.refCount = 0;
            this.free.push(frame);
        }
    }

    /** True when every frame handed out has come back. Used by the leak test. */
    get isBalanced() {
        return this.free.length === this.allocated;
    }
}

export function retain(frame) {
    if (frame) frame.refCount++;
    return frame;
}
