// Dual prime motion vector derivation (ISO/IEC 13818-2, 7.6.3.6).
//
// One field vector is coded and a second is derived for the opposite parity field. The
// derivation is three small steps, each of which is easy to get subtly wrong in a way that
// still produces a plausible picture, so each is pinned here separately.

import test from 'node:test';
import assert from 'node:assert/strict';
import {
    E_BOTTOM_FROM_TOP,
    E_TOP_FROM_BOTTOM,
    dualPrimeComponent,
    halfRoundAwayFromZero,
} from '../../src/motion.js';

test('the // operator rounds to nearest with halves AWAY from zero', () => {
    // Three different divisions appear in this standard and they disagree only on negative
    // and odd values: / truncates toward zero, DIV floors, // rounds half away from zero.
    // Every positive even input makes all three agree, which is why a mix-up survives.
    assert.equal(halfRoundAwayFromZero(0), 0);
    assert.equal(halfRoundAwayFromZero(4), 2);
    assert.equal(halfRoundAwayFromZero(-4), -2);

    // The spec's own worked examples: 3//2 is 2, and -3//2 is -2.
    assert.equal(halfRoundAwayFromZero(3), 2);
    assert.equal(halfRoundAwayFromZero(-3), -2);

    assert.equal(halfRoundAwayFromZero(1), 1, 'a half rounds up, not down');
    assert.equal(halfRoundAwayFromZero(-1), -1, 'and away from zero when negative');

    // Symmetry under negation is the property that distinguishes // from a shift. `x >> 1`
    // would give -2 for -3 by accident and -1 for -1 by luck, but -3 >> 1 is -2 while
    // -1 >> 1 is -1 and 1 >> 1 is 0, so the shift breaks symmetry at 1.
    //
    // Compared with === rather than assert.equal: negating a result of 0 gives -0, and
    // assert/strict treats -0 and 0 as different while JavaScript's own === does not. That
    // is a test artifact, not a decoder property.
    for (let v = -9; v <= 9; v++) {
        assert.ok(
            halfRoundAwayFromZero(-v) === -halfRoundAwayFromZero(v),
            `// must be symmetric under negation, and is not at ${v}`
        );
    }
});

test('dual prime scales by m/2 before correcting for the field line offset', () => {
    // A frame picture with top_field_first: the current top field is one field period from
    // the reference bottom field, and the current bottom field three from the reference top
    // field. The coded vector spans two, hence the halving.
    //
    // Horizontal has no line offset, so e is zero there.
    assert.equal(dualPrimeComponent(4, 1, 0, 0), 2, 'm=1 halves the coded vector');
    assert.equal(dualPrimeComponent(4, 3, 0, 0), 6, 'm=3 scales it by one and a half');

    // The rounding happens after the multiply, not before: 3*3=9, 9//2=5, whereas halving
    // first would give 2*3=6.
    assert.equal(dualPrimeComponent(3, 3, 0, 0), 5, 'scale then round, not round then scale');
});

test('the field line offset correction has opposite signs for the two parities', () => {
    // A bottom field line sits one frame line below the top field line of the same index,
    // and a positive vertical vector reads from lower down (7.6.4). So predicting a bottom
    // field from a top reference reads lower, and a top field from a bottom reference reads
    // higher.
    assert.equal(E_BOTTOM_FROM_TOP, 1);
    assert.equal(E_TOP_FROM_BOTTOM, -1);
    assert.equal(
        E_BOTTOM_FROM_TOP,
        -E_TOP_FROM_BOTTOM,
        'the two corrections must be exact opposites'
    );

    assert.equal(dualPrimeComponent(0, 1, E_BOTTOM_FROM_TOP, 0), 1);
    assert.equal(dualPrimeComponent(0, 1, E_TOP_FROM_BOTTOM, 0), -1);
});

test('the differential vector is added last and only takes -1, 0 or 1', () => {
    for (const dmv of [-1, 0, 1]) {
        assert.equal(
            dualPrimeComponent(6, 1, E_BOTTOM_FROM_TOP, dmv),
            3 + 1 + dmv,
            'dmvector adds on top of the scaled and corrected vector'
        );
    }
});
