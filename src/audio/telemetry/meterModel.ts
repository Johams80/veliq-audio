import { APP_CONFIG } from '../../config/app.config';
import { gainToDb, powerToDb } from '../dsp/units';
import { MF, PeakHoldMeter, VuBallistics } from './meterBallistics';

const RMS_WINDOW_SEC = 0.3;

/** Per-channel display state for the master L/R meter. Fed with real engine meter frames. */
export class ChannelMeterModel {
  peakDb: number = APP_CONFIG.meter.floorDb;
  rmsDb: number = APP_CONFIG.meter.floorDb;
  clipped = false;
  readonly hold = new PeakHoldMeter();
  readonly vu = new VuBallistics();
  private ms = 0;

  consume(peak: number, meanSq: number, absMean: number, dt: number): void {
    const pDb = gainToDb(peak);
    // Instant attack, configured dB/s fall.
    this.peakDb = Math.max(pDb, this.peakDb - APP_CONFIG.meter.peakDecayDbPerSec * dt, APP_CONFIG.meter.floorDb);
    this.hold.update(pDb, dt);
    if (pDb >= APP_CONFIG.meter.clipThresholdDbfs) this.clipped = true;
    // 300 ms exponential RMS integration.
    const a = 1 - Math.exp(-dt / RMS_WINDOW_SEC);
    this.ms += (meanSq - this.ms) * a;
    this.rmsDb = Math.max(APP_CONFIG.meter.floorDb, powerToDb(this.ms));
    this.vu.advance(absMean, dt);
  }

  resetClip(): void {
    this.clipped = false;
  }
}

export class MasterMeterModel {
  readonly left = new ChannelMeterModel();
  readonly right = new ChannelMeterModel();

  setVuReferenceDbfs(db: number): void {
    this.left.vu.setReferenceDbfs(db);
    this.right.vu.setReferenceDbfs(db);
  }

  consume(frame: Float32Array, sampleRate: number): void {
    const dt = frame[MF.frames] / sampleRate;
    this.left.consume(frame[MF.peakL], frame[MF.msL], frame[MF.absL], dt);
    this.right.consume(frame[MF.peakR], frame[MF.msR], frame[MF.absR], dt);
  }
}

/** Gain-reduction model: instant attack, hold, then return toward 0 dB. */
export class GainReductionModel {
  grDb = 0;
  readonly hold = new PeakHoldMeter(1.0, 12, 0);
  private holdDb = 0;

  /** `index`: the meter-frame field carrying the limiter gain. */
  constructor(private readonly index: number = MF.gain) {}

  consume(frame: Float32Array, sampleRate: number): void {
    const dt = frame[MF.frames] / sampleRate;
    const g = frame[this.index];
    const db = Math.min(0, gainToDb(g)); // ≤ 0
    // Display GR as a positive amount for hold logic.
    this.grDb = Math.min(db, this.grDb + 20 * dt);
    const amount = -db;
    this.holdDb = this.hold.update(amount, dt);
  }

  get heldDb(): number {
    return this.holdDb;
  }
}
