import { describe, expect, it } from 'vitest';
import { DRAG_PIXELS_FULL_RANGE, dragValue, normToAngle, normToValue, stepValue, valueToNorm } from '../../src/components/hardware/knobMath';

const R = { min: -60, max: 0, step: 0.5 };

describe('knob math', () => {
  it('linear taper maps the range onto 0..1', () => {
    expect(valueToNorm(-60, R)).toBe(0);
    expect(valueToNorm(0, R)).toBe(1);
    expect(normToValue(0.5, R)).toBe(-30);
  });

  it('log taper is geometric', () => {
    const r = { min: 20, max: 20000, taper: 'log' as const };
    expect(normToValue(0.5, r)).toBeCloseTo(Math.sqrt(20 * 20000), 6);
    expect(valueToNorm(normToValue(0.3, r), r)).toBeCloseTo(0.3, 12);
  });

  it('a full-range drag sweeps the whole range; Shift is exactly 10× finer', () => {
    expect(dragValue(-60, DRAG_PIXELS_FULL_RANGE, false, R)).toBe(0);
    const coarse = dragValue(-30, 20, false, R) - -30;
    const fine = dragValue(-30, 20, true, R) - -30;
    expect(coarse / fine).toBeCloseTo(10, 9);
  });

  it('steps and clamps', () => {
    expect(stepValue(-30, 1, R)).toBeCloseTo(-29.5, 9);
    expect(stepValue(-30, -1, R, 10)).toBeCloseTo(-35, 9);
    expect(stepValue(0, 1, R)).toBe(0);
  });

  it('sweep spans −135°…+135°', () => {
    expect(normToAngle(0)).toBe(-135);
    expect(normToAngle(1)).toBe(135);
  });
});
