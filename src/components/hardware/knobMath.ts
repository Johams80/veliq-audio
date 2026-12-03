import { clamp } from '../../audio/dsp/units';

export type Taper = 'linear' | 'log';

export interface KnobRange {
  min: number;
  max: number;
  taper?: Taper;
  /** Value change per keyboard arrow / wheel notch, in value units (linear) — or normalized when taper is log. */
  step?: number;
}

/** Pixels of vertical drag for a full sweep (coarse). Shift divides speed by 10. */
export const DRAG_PIXELS_FULL_RANGE = 200;
export const FINE_FACTOR = 10;
/** Knob sweep in degrees (−135° … +135°). */
export const SWEEP_DEG = 270;

export function valueToNorm(v: number, r: KnobRange): number {
  const x = clamp(v, r.min, r.max);
  if (r.taper === 'log' && r.min > 0) return Math.log(x / r.min) / Math.log(r.max / r.min);
  return (x - r.min) / (r.max - r.min);
}

export function normToValue(n: number, r: KnobRange): number {
  const t = clamp(n, 0, 1);
  if (r.taper === 'log' && r.min > 0) return r.min * Math.pow(r.max / r.min, t);
  return r.min + t * (r.max - r.min);
}

/** New value after a vertical drag of `dyPixels` (positive = up). */
export function dragValue(start: number, dyPixels: number, fine: boolean, r: KnobRange): number {
  const dn = dyPixels / DRAG_PIXELS_FULL_RANGE / (fine ? FINE_FACTOR : 1);
  return normToValue(valueToNorm(start, r) + dn, r);
}

function defaultStepNorm(r: KnobRange): number {
  if (r.step && r.taper !== 'log') return r.step / (r.max - r.min);
  return r.step ?? 0.01;
}

/** One notch: arrow key or wheel. `multiplier` = 10 for PageUp/Down. */
export function stepValue(v: number, direction: 1 | -1, r: KnobRange, multiplier = 1, fine = false): number {
  const dn = defaultStepNorm(r) * multiplier * direction / (fine ? FINE_FACTOR : 1);
  return normToValue(valueToNorm(v, r) + dn, r);
}

export function normToAngle(n: number): number {
  return -SWEEP_DEG / 2 + clamp(n, 0, 1) * SWEEP_DEG;
}

/** SVG arc path from angle a0 to a1 (degrees, 0 = 12 o'clock, clockwise). */
export function arcPath(cx: number, cy: number, radius: number, a0: number, a1: number): string {
  const p = (a: number) => {
    const rad = ((a - 90) * Math.PI) / 180;
    return [cx + radius * Math.cos(rad), cy + radius * Math.sin(rad)] as const;
  };
  const [x0, y0] = p(a0);
  const [x1, y1] = p(a1);
  const large = Math.abs(a1 - a0) > 180 ? 1 : 0;
  const sweep = a1 >= a0 ? 1 : 0;
  return `M ${x0.toFixed(2)} ${y0.toFixed(2)} A ${radius} ${radius} 0 ${large} ${sweep} ${x1.toFixed(2)} ${y1.toFixed(2)}`;
}
