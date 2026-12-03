import { APP_CONFIG } from '../../config/app.config';
import { gainToDb } from '../dsp/units';

/**
 * Meter frame layout written by the engine once per render quantum (128
 * frames), per output: [peakL, peakR, meanSqL, meanSqR, absMeanL, absMeanR,
 * limiterGain, frames].
 */
export const METER_STRIDE = 8;
export const MF = {
  peakL: 0,
  peakR: 1,
  msL: 2,
  msR: 3,
  absL: 4,
  absR: 5,
  /** True-Peak Limiter: lowest gain in the block (1 = untouched). */
  gain: 6,
  frames: 7,
} as const;

/** Peak meter with hold + linear-in-dB decay. Times in seconds. */
export class PeakHoldMeter {
  private heldDb: number;
  private holdLeft = 0;
  private readonly floorDb: number;
  constructor(
    private readonly holdSec: number = APP_CONFIG.meter.peakHoldMs / 1000,
    private readonly decayDbPerSec: number = APP_CONFIG.meter.peakDecayDbPerSec,
    floorDb: number = APP_CONFIG.meter.floorDb,
  ) {
    this.floorDb = floorDb;
    this.heldDb = floorDb;
  }

  update(peakDb: number, dt: number): number {
    if (peakDb >= this.heldDb) {
      this.heldDb = peakDb;
      this.holdLeft = this.holdSec;
    } else if (this.holdLeft > 0) {
      this.holdLeft -= dt;
    } else {
      this.heldDb = Math.max(this.floorDb, peakDb, this.heldDb - this.decayDbPerSec * dt);
    }
    return this.heldDb;
  }

  get value(): number {
    return this.heldDb;
  }

  reset(): void {
    this.heldDb = this.floorDb;
    this.holdLeft = 0;
  }
}

/** Dimensionless step response of a 2nd-order system with damping ζ (ωn = 1). */
function step2(tau: number, zeta: number): number {
  const wd = Math.sqrt(1 - zeta * zeta);
  return 1 - Math.exp(-zeta * tau) * (Math.cos(wd * tau) + (zeta / wd) * Math.sin(wd * tau));
}

/**
 * Solves for the natural frequency ωn (rad/s) such that the step response first
 * reaches `target` (e.g. 0.99) at `riseSec`, given an overshoot fraction.
 */
export function solveVuDynamics(riseSec: number, overshoot: number, target = 0.99): { zeta: number; omegaN: number } {
  const lnOs = Math.log(overshoot);
  const zeta = -lnOs / Math.sqrt(Math.PI * Math.PI + lnOs * lnOs);
  // First dimensionless time where step2 ≥ target (it is monotonic up to the first peak at π/ωd).
  let lo = 0;
  let hi = Math.PI / Math.sqrt(1 - zeta * zeta);
  for (let i = 0; i < 80; i++) {
    const mid = (lo + hi) / 2;
    if (step2(mid, zeta) >= target) hi = mid;
    else lo = mid;
  }
  return { zeta, omegaN: hi / riseSec };
}

/**
 * Analog VU needle: full-wave rectified input driving a 2nd-order mechanical
 * system (300 ms to 99 %, ~1.5 % overshoot). Calibrated so a sine whose peak is
 * at the reference level (default −18 dBFS) reads 0 VU. Integrated with semi-implicit Euler sub-steps.
 */
export class VuBallistics {
  private x = 0;
  private v = 0;
  private readonly zeta: number;
  private readonly wn: number;
  /** Rectified mean of the 0 VU reference sine: (2/π)·A_ref. */
  private ref: number;
  private readonly maxStep: number;

  constructor(
    riseMs: number = APP_CONFIG.meter.vuIntegrationMs,
    overshoot: number = APP_CONFIG.meter.vuOvershoot,
    referenceDbfs: number = APP_CONFIG.meter.vuReferenceDbfs,
  ) {
    const d = solveVuDynamics(riseMs / 1000, overshoot);
    this.zeta = d.zeta;
    this.wn = d.omegaN;
    this.ref = 0;
    this.setReferenceDbfs(referenceDbfs);
    this.maxStep = 1 / (this.wn * 40);
  }

  /** Re-calibrate: a sine whose peak is at `db` dBFS reads 0 VU. Needle physics are unaffected. */
  setReferenceDbfs(db: number): void {
    this.ref = (2 / Math.PI) * Math.pow(10, db / 20);
  }

  get reference(): number {
    return this.ref;
  }

  /** Advance by `dt` seconds with rectified-mean input `absMean` held constant. */
  advance(absMean: number, dt: number): void {
    let remaining = dt;
    const wn2 = this.wn * this.wn;
    const c = 2 * this.zeta * this.wn;
    while (remaining > 1e-12) {
      const h = Math.min(remaining, this.maxStep);
      this.v += (wn2 * (absMean - this.x) - c * this.v) * h;
      this.x += this.v * h;
      remaining -= h;
    }
  }

  /** Needle deflection relative to 0 VU, in dB (VU). */
  get vu(): number {
    return gainToDb(Math.max(this.x, 1e-9) / this.reference);
  }

  /** Raw needle position in the input's linear units. */
  get position(): number {
    return this.x;
  }

  reset(): void {
    this.x = 0;
    this.v = 0;
  }
}
