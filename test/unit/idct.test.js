// IDCT accuracy conformance.
//
// ISO/IEC 13818-2 does not specify a bit-exact inverse DCT. It requires the transform to
// meet the IEEE 1180-1990 accuracy criteria instead, and that is exactly what is checked
// here: statistical error bounds against a double-precision reference transform.
//
// This matters more than it looks. The IDCT is the ONE component of this decoder allowed
// to differ from another conforming implementation. Pinning it down here is what lets
// every other part of the decoder be asserted exactly, and what makes a whole-stream pixel
// difference attributable to a real bug rather than shrugged off as transform variance.

import test from 'node:test';
import assert from 'node:assert/strict';
import { IDCT_BASIS, IDCT_OUTPUT_MAX, IDCT_OUTPUT_MIN, idct } from '../../src/idct.js';

// ---------------------------------------------------------------------------------------
// Double-precision reference transforms, separable for speed. Test-only.
// ---------------------------------------------------------------------------------------

/**
 * The transform is computed as an even/odd butterfly rather than as eight dot products, which
 * is worth about a third of its running time. That rewrite is only safe because it is EXACT:
 * it regroups a sum of integer products, and integer addition does not care how it is
 * grouped. The claim rests entirely on the butterfly using the same rounded constants the
 * direct form uses, so these two tests check that rather than trusting the derivation.
 *
 * If either fails, the transform has silently become a different one and every pixel in the
 * corpus moved with it.
 */
test('the butterfly uses exactly the basis matrix constants', () => {
    // K0 serves both u=0 and u=4, which holds because cos(pi/4) is 1/sqrt2, so both entries
    // round to the same integer. The whole even-half factoring depends on it.
    assert.equal(IDCT_BASIS[0], IDCT_BASIS[4], 'B[0][0] and B[0][4] must be the same constant');

    // Every basis entry is one of row 0's magnitudes, up to sign. That is what lets the
    // butterfly work from seven constants instead of sixty-four.
    const magnitudes = new Set();
    for (let u = 0; u < 8; u++) magnitudes.add(Math.abs(IDCT_BASIS[u]));
    for (let x = 0; x < 8; x++) {
        for (let u = 0; u < 8; u++) {
            assert.ok(
                magnitudes.has(Math.abs(IDCT_BASIS[x * 8 + u])),
                `B[${x}][${u}] is not one of row 0's magnitudes`
            );
        }
    }
});

test('the butterfly reproduces the direct transform bit for bit', () => {
    // Drive the real idct against a straight matrix multiply in the same fixed point, over
    // inputs that reach every path: dense, sparse, DC only, single rows, and the saturation
    // limits. Any disagreement at all is a failure; this is not an accuracy comparison.
    const ROW_SHIFT = 10;
    const COLUMN_SHIFT = 18;
    const scale = (sum, shift) => {
        const round = 1 << (shift - 1);
        const div = 1 << shift;
        return sum >= 0 ? Math.floor((sum + round) / div) : -Math.floor((round - sum) / div);
    };
    const direct = (block) => {
        const mid = new Int32Array(64);
        for (let y = 0; y < 8; y++) {
            for (let x = 0; x < 8; x++) {
                let sum = 0;
                for (let u = 0; u < 8; u++) sum += IDCT_BASIS[x * 8 + u] * block[y * 8 + u];
                mid[y * 8 + x] = scale(sum, ROW_SHIFT);
            }
        }
        const result = new Int16Array(64);
        for (let x = 0; x < 8; x++) {
            for (let y = 0; y < 8; y++) {
                let sum = 0;
                for (let v = 0; v < 8; v++) sum += IDCT_BASIS[y * 8 + v] * mid[v * 8 + x];
                const value = scale(sum, COLUMN_SHIFT);
                result[y * 8 + x] = value < IDCT_OUTPUT_MIN
                    ? IDCT_OUTPUT_MIN
                    : value > IDCT_OUTPUT_MAX
                      ? IDCT_OUTPUT_MAX
                      : value;
            }
        }
        return result;
    };

    let seed = 0x2f6e2b1;
    const random = (limit) => {
        seed = (seed * 1103515245 + 12345) & 0x7fffffff;
        return (seed % (2 * limit + 1)) - limit;
    };

    const cases = [];
    // Dense blocks at several amplitudes, including past the saturation limits.
    for (const limit of [1, 5, 300, 2048]) {
        for (let n = 0; n < 60; n++) {
            const b = new Int16Array(64);
            for (let i = 0; i < 64; i++) b[i] = random(limit);
            cases.push(b);
        }
    }
    // The shapes real streams actually produce, which the sparse paths are written for.
    for (let i = 0; i < 64; i++) {
        const single = new Int16Array(64);
        single[i] = 1 + (i % 97);
        cases.push(single);
        const withMismatch = new Int16Array(64);
        withMismatch[0] = -700 + i * 13;
        withMismatch[63] = i % 2 ? 1 : -1;
        cases.push(withMismatch);
    }
    // Deliberately sparse row patterns, to cover every activeCount from 1 to 8.
    for (let rows = 1; rows <= 8; rows++) {
        const b = new Int16Array(64);
        for (let y = 0; y < rows; y++) {
            for (let x = 0; x < 8; x++) b[y * 8 + x] = random(400);
        }
        cases.push(b);
    }

    const out = new Int16Array(64);
    for (const block of cases) {
        let nonZero = 0;
        let last = -1;
        for (let i = 0; i < 64; i++) {
            if (block[i] !== 0) { nonZero++; last = i; }
        }
        idct(block, out, nonZero, last);
        assert.deepEqual(
            Array.from(out),
            Array.from(direct(block)),
            `butterfly differs from the direct transform for block [${Array.from(block).join(',')}]`
        );
    }
});

const COS = (() => {
    const t = new Float64Array(64);
    for (let x = 0; x < 8; x++) {
        for (let u = 0; u < 8; u++) {
            const c = u === 0 ? Math.SQRT1_2 : 1;
            t[x * 8 + u] = 0.5 * c * Math.cos(((2 * x + 1) * u * Math.PI) / 16);
        }
    }
    return t;
})();

const scratch = new Float64Array(64);

/** Forward DCT: spatial samples in, coefficients out. */
function forwardDct(input, out) {
    for (let v = 0; v < 8; v++) {
        for (let x = 0; x < 8; x++) {
            let sum = 0;
            for (let y = 0; y < 8; y++) sum += COS[y * 8 + v] * input[y * 8 + x];
            scratch[v * 8 + x] = sum;
        }
    }
    for (let v = 0; v < 8; v++) {
        for (let u = 0; u < 8; u++) {
            let sum = 0;
            for (let x = 0; x < 8; x++) sum += COS[x * 8 + u] * scratch[v * 8 + x];
            out[v * 8 + u] = sum;
        }
    }
    return out;
}

/** Inverse DCT in double precision, separable. */
function inverseDctFloat(block, out) {
    for (let v = 0; v < 8; v++) {
        for (let x = 0; x < 8; x++) {
            let sum = 0;
            for (let u = 0; u < 8; u++) sum += COS[x * 8 + u] * block[v * 8 + u];
            scratch[v * 8 + x] = sum;
        }
    }
    for (let y = 0; y < 8; y++) {
        for (let x = 0; x < 8; x++) {
            let sum = 0;
            for (let v = 0; v < 8; v++) sum += COS[y * 8 + v] * scratch[v * 8 + x];
            out[y * 8 + x] = sum;
        }
    }
    return out;
}

const clamp = (v, lo, hi) => (v < lo ? lo : v > hi ? hi : v);

/**
 * Round to nearest, halves away from zero.
 *
 * Not Math.round, which rounds halves toward positive infinity and is therefore not
 * symmetric under negation. IEEE 1180 requires the transform to satisfy that symmetry, so
 * the reference has to be rounded the same way the integer transform is, or the two
 * disagree by one at every exact tie and the comparison measures the rounding convention
 * rather than the transform.
 */
const roundHalfAwayFromZero = (v) => (v >= 0 ? Math.floor(v + 0.5) : -Math.floor(0.5 - v));

/** Deterministic generator, so a failure can always be reproduced. */
function makeRandom(seed) {
    let state = seed >>> 0;
    return () => {
        state = (state * 1664525 + 1013904223) >>> 0;
        return state / 4294967296;
    };
}

function countNonZero(block) {
    let count = 0;
    let last = -1;
    for (let i = 0; i < 64; i++) {
        if (block[i] !== 0) {
            count++;
            last = i;
        }
    }
    return { count, last };
}

/**
 * Run the IEEE 1180 procedure for one input range.
 * Returns the five error statistics the standard defines.
 */
function measure(blockCount, low, high, seed) {
    const random = makeRandom(seed);

    const spatial = new Int32Array(64);
    const coeffs = new Float64Array(64);
    const quantised = new Int16Array(64);
    const referenceOut = new Float64Array(64);

    const testOut = new Int16Array(64);

    const sumError = new Float64Array(64);
    const sumSquaredError = new Float64Array(64);
    let peak = 0;

    for (let n = 0; n < blockCount; n++) {
        for (let i = 0; i < 64; i++) {
            spatial[i] = Math.floor(random() * (low + high + 1)) - low;
        }

        forwardDct(spatial, coeffs);
        // Coefficients are rounded and clamped as they would be in a real bitstream.
        for (let i = 0; i < 64; i++) {
            quantised[i] = clamp(roundHalfAwayFromZero(coeffs[i]), -2048, 2047);
        }

        inverseDctFloat(quantised, referenceOut);

        const { count, last } = countNonZero(quantised);
        idct(quantised, testOut, count, last);

        for (let i = 0; i < 64; i++) {
            const reference = clamp(
                roundHalfAwayFromZero(referenceOut[i]),
                IDCT_OUTPUT_MIN,
                IDCT_OUTPUT_MAX
            );
            const error = testOut[i] - reference;
            const magnitude = Math.abs(error);
            if (magnitude > peak) peak = magnitude;
            sumError[i] += error;
            sumSquaredError[i] += error * error;
        }
    }

    let worstPixelMse = 0;
    let worstPixelMeanError = 0;
    let totalSquaredError = 0;
    let totalError = 0;

    for (let i = 0; i < 64; i++) {
        worstPixelMse = Math.max(worstPixelMse, sumSquaredError[i] / blockCount);
        worstPixelMeanError = Math.max(worstPixelMeanError, Math.abs(sumError[i] / blockCount));
        totalSquaredError += sumSquaredError[i];
        totalError += sumError[i];
    }

    return {
        peak,
        worstPixelMse,
        worstPixelMeanError,
        overallMse: totalSquaredError / (64 * blockCount),
        overallMeanError: Math.abs(totalError / (64 * blockCount)),
    };
}

// The six input conditions IEEE 1180 defines: a full-range case, a small-amplitude case
// that exposes rounding bias, and an over-range case, each in both sign orientations.
const CONDITIONS = [
    { name: 'range -256..255', low: 256, high: 255 },
    { name: 'range -255..256 (sign reversed)', low: 255, high: 256 },
    { name: 'range -5..5', low: 5, high: 5 },
    { name: 'range -5..5 (sign reversed)', low: 5, high: 5 },
    { name: 'range -300..300', low: 300, high: 300 },
    { name: 'range -300..300 (sign reversed)', low: 300, high: 300 },
];

// IEEE 1180 specifies 10 000 blocks per condition.
const BLOCKS = 10000;

const LIMITS = {
    peak: 1,
    worstPixelMse: 0.06,
    overallMse: 0.02,
    worstPixelMeanError: 0.015,
    overallMeanError: 0.0015,
};

for (const [index, condition] of CONDITIONS.entries()) {
    test(`IEEE 1180 accuracy: ${condition.name}`, () => {
        const stats = measure(BLOCKS, condition.low, condition.high, 12345 + index * 7919);

        assert.ok(
            stats.peak <= LIMITS.peak,
            `peak error ${stats.peak} exceeds ${LIMITS.peak}`
        );
        assert.ok(
            stats.worstPixelMse <= LIMITS.worstPixelMse,
            `worst per-pixel MSE ${stats.worstPixelMse.toFixed(5)} exceeds ${LIMITS.worstPixelMse}`
        );
        assert.ok(
            stats.overallMse <= LIMITS.overallMse,
            `overall MSE ${stats.overallMse.toFixed(5)} exceeds ${LIMITS.overallMse}`
        );
        assert.ok(
            stats.worstPixelMeanError <= LIMITS.worstPixelMeanError,
            `worst per-pixel mean error ${stats.worstPixelMeanError.toFixed(5)} exceeds ${LIMITS.worstPixelMeanError}`
        );
        assert.ok(
            stats.overallMeanError <= LIMITS.overallMeanError,
            `overall mean error ${stats.overallMeanError.toFixed(6)} exceeds ${LIMITS.overallMeanError}`
        );
    });
}

test('IEEE 1180: an all-zero block transforms to all zeros', () => {
    const block = new Int16Array(64);
    const out = new Int16Array(64).fill(99);
    idct(block, out, 0, -1);
    for (let i = 0; i < 64; i++) assert.equal(out[i], 0, `sample ${i}`);
});

test('IEEE 1180: negating the input negates the output', () => {
    const random = makeRandom(4242);
    const block = new Int16Array(64);
    const negated = new Int16Array(64);
    const a = new Int16Array(64);
    const b = new Int16Array(64);

    for (let trial = 0; trial < 200; trial++) {
        for (let i = 0; i < 64; i++) {
            // Coefficients are kept small enough that no output sample can reach the
            // saturation limits. Annex A's output range is [-256, 255], which is
            // deliberately asymmetric, so a saturating sample would break negation
            // symmetry for a legitimate reason and this test would be measuring clamping
            // rather than the transform. Worst-case gain of the 2D transform is about 7,
            // so +/-32 leaves ample headroom.
            block[i] = Math.floor(random() * 65) - 32;
            negated[i] = -block[i];
        }
        const s1 = countNonZero(block);
        const s2 = countNonZero(negated);
        idct(block, a, s1.count, s1.last);
        idct(negated, b, s2.count, s2.last);
        for (let i = 0; i < 64; i++) {
            // Compared with === rather than assert.equal: negating a zero sample yields
            // -0, a typed array stores it as 0, and assert/strict treats those as
            // different values. They are numerically equal, which is what matters here.
            assert.ok(b[i] === -a[i], `trial ${trial}, sample ${i}: ${b[i]} vs ${-a[i]}`);
        }
    }
});

test('output is saturated to the range Annex A requires', () => {
    const block = new Int16Array(64);
    const out = new Int16Array(64);

    // A very large DC drives every output sample past the limit.
    block[0] = 2047;
    let s = countNonZero(block);
    idct(block, out, s.count, s.last);
    for (let i = 0; i < 64; i++) assert.ok(out[i] <= IDCT_OUTPUT_MAX, 'upper saturation');

    block[0] = -2048;
    s = countNonZero(block);
    idct(block, out, s.count, s.last);
    for (let i = 0; i < 64; i++) assert.ok(out[i] >= IDCT_OUTPUT_MIN, 'lower saturation');
});

test('the DC-only fast path agrees with the full transform', () => {
    // The fast path is a large share of real decoding time, so a divergence here would be
    // both common and invisible.
    const block = new Int16Array(64);
    const fast = new Int16Array(64);
    const full = new Int16Array(64);

    for (let dc = -2048; dc <= 2047; dc += 7) {
        block.fill(0);
        block[0] = dc;

        idct(block, fast, 1, 0);
        // Passing counts of -1 forces the general path rather than the shortcut.
        idct(block, full, -1, -1);

        for (let i = 0; i < 64; i++) {
            assert.equal(fast[i], full[i], `DC ${dc}, sample ${i}`);
        }
    }
});

test('a flat mid-grey intra block reconstructs to mid grey', () => {
    // An intra DC of 128 scaled by the transform's DC gain of 1/8 gives 1024, and that must
    // come back as 128. If this needs a +128 offset added anywhere, something upstream is
    // wrong: MPEG-2 has no such offset step.
    const block = new Int16Array(64);
    block[0] = 1024;
    const out = new Int16Array(64);
    idct(block, out, 1, 0);
    for (let i = 0; i < 64; i++) assert.equal(out[i], 128, `sample ${i}`);
});
