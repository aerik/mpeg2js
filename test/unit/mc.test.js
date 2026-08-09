// Motion compensation reads outside the picture.
//
// A conforming bitstream never asks for one. ISO/IEC 13818-2 7.6.3.8 requires that a stream
// only demand predictions from slices actually encoded, which under the restricted slice
// structure that MP@ML and MP@HL both use means reconstructed vectors never refer to samples
// outside the coded picture. None of this is reachable from valid input.
//
// It is reachable from damaged input, which for a DICOM viewer means a truncated transfer or
// a corrupted frame rather than anything exotic. Table 7-8 permits vectors up to 2048 samples
// at f_code 9 while the replicated border is 32 luma samples, so a corrupt vector can land far
// past the end of the plane. Before the clamp, one sample past the border wrapped onto the
// neighbouring row and anything further ran off the typed array and returned zeros. Both read
// as a broken decoder rather than as broken input.

import test from 'node:test';
import assert from 'node:assert/strict';
import { Frame, LUMA_BORDER, CHROMA_BORDER } from '../../src/frame.js';
import { predictBlock } from '../../src/mc.js';

/** A reference frame whose every sample is distinguishable, with its borders replicated. */
function gradientFrame(mbWidth = 6, mbHeight = 6) {
    const frame = new Frame(mbWidth, mbHeight);
    for (let y = 0; y < frame.codedHeight; y++) {
        for (let x = 0; x < frame.codedWidth; x++) {
            frame.y[frame.lumaOffset(x, y)] = 1 + ((x * 3 + y * 7) % 200);
        }
    }
    for (let y = 0; y < frame.codedHeight >> 1; y++) {
        for (let x = 0; x < frame.codedWidth >> 1; x++) {
            frame.cb[frame.chromaOffset(x, y)] = 1 + ((x * 5 + y * 11) % 200);
            frame.cr[frame.chromaOffset(x, y)] = 1 + ((x * 13 + y * 2) % 200);
        }
    }
    frame.padBorders();
    return frame;
}

/**
 * The five ways a plane gets read. Field addressing doubles the stride and halves both the
 * row count and the vertical border measured in its own rows, so each is checked separately:
 * the margin the clamp relies on disappears entirely in the field cases.
 */
function geometries(frame) {
    const luma = {
        plane: frame.y, base: frame.lumaOrigin, planeStride: frame.lumaStride,
        pictureWidth: frame.codedWidth, pictureHeight: frame.codedHeight, border: LUMA_BORDER,
    };
    const cb = {
        plane: frame.cb, base: frame.chromaOrigin, planeStride: frame.chromaStride,
        pictureWidth: frame.codedWidth >> 1, pictureHeight: frame.codedHeight >> 1,
        border: CHROMA_BORDER,
    };
    const cr = { ...cb, plane: frame.cr };

    return [
        { name: 'luma, frame', ...luma, parity: 0, rowStep: 1, block: [16, 16] },
        { name: 'luma, top field', ...luma, parity: 0, rowStep: 2, block: [16, 16] },
        { name: 'luma, bottom field, 16x8', ...luma, parity: 1, rowStep: 2, block: [16, 8] },
        { name: 'chroma, frame', ...cb, parity: 0, rowStep: 1, block: [8, 8] },
        { name: 'chroma, bottom field', ...cr, parity: 1, rowStep: 2, block: [8, 4] },
    ].map((g) => ({
        ...g,
        isFrame: g.rowStep === 1,
        // What predictBlock is handed.
        origin: g.base + g.parity * g.planeStride,
        stride: g.planeStride * g.rowStep,
        // The addressing mode's own row count and vertical border, in its own rows.
        rows: g.pictureHeight / g.rowStep,
        rowBorder: g.border / g.rowStep,
    }));
}

/** Run one prediction and return the block. */
function predict(g, x, y, mvX, mvY) {
    const [width, height] = g.block;
    const dest = new Uint8Array(width * height).fill(0xaa);
    predictBlock(
        dest, 0, width,
        g.plane, g.origin, g.stride, g.pictureWidth, g.border,
        x, y, width, height, mvX, mvY
    );
    return dest;
}

/** Interpolate with a caller-supplied sample accessor, so ground truths differ only in it. */
function interpolate(g, x, y, mvX, mvY, at) {
    const [width, height] = g.block;
    const out = new Uint8Array(width * height);
    const intX = mvX >> 1;
    const intY = mvY >> 1;
    const halfX = mvX & 1;
    const halfY = mvY & 1;

    for (let row = 0; row < height; row++) {
        for (let col = 0; col < width; col++) {
            const px = x + intX + col;
            const py = y + intY + row;
            let value;
            if (!halfX && !halfY) value = at(px, py);
            else if (halfX && !halfY) value = (at(px, py) + at(px + 1, py) + 1) >> 1;
            else if (!halfX && halfY) value = (at(px, py) + at(px, py + 1) + 1) >> 1;
            else {
                value = (at(px, py) + at(px + 1, py) + at(px, py + 1) + at(px + 1, py + 1) + 2) >> 2;
            }
            out[row * width + col] = value;
        }
    }
    return out;
}

const clamp = (v, lo, hi) => (v < lo ? lo : v > hi ? hi : v);

/**
 * Ground truth A: the nearest read window that fits inside the padded plane, computed by
 * clamping the window's origin outright. predictBlock reaches the same place by arithmetic on
 * the byte offset instead, so agreeing proves the offset arithmetic, the half-pel tap
 * accounting and the field parity all survive the clamp.
 */
function windowClamped(g, x, y, mvX, mvY) {
    const [width, height] = g.block;
    const halfX = mvX & 1;
    const halfY = mvY & 1;
    const srcX = clamp(x + (mvX >> 1), -g.border, g.pictureWidth + g.border - width - halfX);
    const srcY = clamp(y + (mvY >> 1), -g.rowBorder, g.rows + g.rowBorder - height - halfY);
    const raw = (col, row) => g.plane[g.origin + row * g.stride + col];
    // Passing the half-pel bits alone as the vector leaves the integer part at zero, so the
    // window starts exactly at (srcX, srcY) and nothing else is clamped.
    return interpolate(g, srcX, srcY, halfX, halfY, raw);
}

/** Ground truth B: clamp every sample coordinate into the picture itself. */
function pictureSample(g) {
    return (col, row) => {
        const c = clamp(col, 0, g.pictureWidth - 1);
        const r = clamp(row, 0, g.rows - 1);
        return g.plane[g.origin + r * g.stride + c];
    };
}

/** Positions and vectors that straddle every boundary the clamp has. */
function cases(g) {
    const [width, height] = g.block;
    const positions = [[0, 0], [g.pictureWidth - width, g.rows - height], [width, height]];
    const vectors = [
        [0, 0], [1, 1], [-3, 5],
        [-2 * g.border, -2 * g.rowBorder],
        [-2 * (g.border + 1), 0], [0, -2 * (g.rowBorder + 1)],
        [-2 * (g.border + 1) - 1, -2 * (g.rowBorder + 1) - 1],
        [2 * 512, 2 * 512], [-2 * 512, -2 * 512],
        [2 * 2048 + 1, 2 * 2048 + 1], [-2 * 2048, -2 * 2048],
    ];
    const out = [];
    for (const [x, y] of positions) for (const [mvX, mvY] of vectors) out.push([x, y, mvX, mvY]);
    return out;
}

test('the border is wide enough for a window clamp to equal a per-sample clamp', () => {
    // predictBlock moves the whole read window rather than each sample, which is only
    // equivalent if a window pushed against the border still resolves every sample to the
    // same place a per-sample clamp would. That needs border + 1 >= blockSize + 1, counting
    // the extra half-pel tap. The field cases meet it with nothing to spare, so shrinking
    // either border breaks the equivalence quietly rather than obviously.
    for (const g of geometries(gradientFrame())) {
        const [width, height] = g.block;
        assert.ok(g.border + 1 >= width + 1, `${g.name}: horizontal border too narrow`);
        assert.ok(g.rowBorder + 1 >= height + 1, `${g.name}: vertical border too narrow`);
    }
});

test('an out of range vector reads the nearest window inside the padded plane', () => {
    // No row wrap, no reads off the end, field parity preserved, and saturating rather than
    // doing something arbitrary once the vector leaves the plane.
    for (const g of geometries(gradientFrame())) {
        for (const [x, y, mvX, mvY] of cases(g)) {
            assert.deepEqual(
                Array.from(predict(g, x, y, mvX, mvY)),
                Array.from(windowClamped(g, x, y, mvX, mvY)),
                `${g.name}: block at (${x}, ${y}) with vector (${mvX}, ${mvY})`
            );
        }
    }
});

test('frame predictions past the border are exactly edge replication', () => {
    // For frame addressing, clamping the window and clamping every sample coordinate into the
    // picture give the same answer, because each border sample already holds the edge sample
    // replicated and the border is wider than a block. So the degradation is not merely
    // bounded, it is exactly what a per-sample clamp would have produced.
    //
    // Field addressing is deliberately excluded, and the reason is a real limitation rather
    // than an oversight. Borders are replicated a frame row at a time, so every row below the
    // picture holds the last FRAME row, which belongs to the bottom field. A top field
    // prediction pushed past the bottom edge therefore picks up the other field's last line
    // rather than its own, and no clamp inside predictBlock can recover a line the padding
    // never stored. Padding per parity would fix the field case and break the frame case in
    // exchange, which is why ffmpeg pads per frame row as well. What field addressing gets
    // instead is the assertion above: samples still come from the last line or two of the
    // picture, which is a sane degradation for input that is already damaged.
    for (const g of geometries(gradientFrame())) {
        if (!g.isFrame) continue;
        const at = pictureSample(g);
        for (const [x, y, mvX, mvY] of cases(g)) {
            assert.deepEqual(
                Array.from(predict(g, x, y, mvX, mvY)),
                Array.from(interpolate(g, x, y, mvX, mvY, at)),
                `${g.name}: block at (${x}, ${y}) with vector (${mvX}, ${mvY})`
            );
        }
    }
});

test('extreme vectors neither throw nor write outside the destination', () => {
    const g = geometries(gradientFrame())[0];
    const [width, height] = g.block;

    // Guard bytes on both sides, so an overrun in either direction is visible.
    const guarded = new Uint8Array(width * height + 64).fill(0x5a);
    const destOffset = 32;

    for (const mv of [1 << 20, -(1 << 20), 0x7ffffff, -0x7ffffff]) {
        predictBlock(
            guarded, destOffset, width,
            g.plane, g.origin, g.stride, g.pictureWidth, g.border,
            0, 0, width, height, mv, mv
        );
        for (let i = 0; i < destOffset; i++) {
            assert.equal(guarded[i], 0x5a, `wrote before the destination with vector ${mv}`);
        }
        for (let i = destOffset + width * height; i < guarded.length; i++) {
            assert.equal(guarded[i], 0x5a, `wrote past the destination with vector ${mv}`);
        }
        // And the samples stay real: no zero-filled block from reading off the end.
        for (let i = destOffset; i < destOffset + width * height; i++) {
            assert.ok(guarded[i] > 0, `vector ${mv} produced a zero sample`);
        }
    }
});
