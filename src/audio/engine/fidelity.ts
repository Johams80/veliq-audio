/**
 * Bit-perfect verification for the native output.
 *
 * The native engine counts, per telemetry window (~33 ms), the frames it passed through as the
 * exact samples it read from the track and the frames some stage changed; the output stage
 * counts the frames it had to requantize with dither. Together with the route (upsampled or
 * rate-converted tracks are by definition not the file's own samples) that gives an honest,
 * measured verdict, not one inferred from settings.
 */

export type Fidelity = 'idle' | 'bit-perfect' | 'processed';

export interface FidelityWindow {
  exactFrames: number;
  processedFrames: number;
  ditheredFrames: number;
}

export interface FidelityRoute {
  upsampled: boolean;
  converted: boolean;
  /** The track is DSD converted to PCM: never the file's own samples. */
  dsd?: boolean;
}

/** Verdict for one telemetry window. */
export function windowVerdict(w: FidelityWindow, route: FidelityRoute | null): Fidelity {
  if (w.exactFrames + w.processedFrames === 0) return 'idle';
  if (w.processedFrames > 0 || w.ditheredFrames > 0) return 'processed';
  if (route && (route.upsampled || route.converted || route.dsd)) return 'processed';
  return 'bit-perfect';
}

/** Windows a verdict must hold before it is shown: bit-perfect is only claimed after ~0.33 s. */
const HOLD: Record<Exclude<Fidelity, 'idle'>, number> = { 'bit-perfect': 10, processed: 3 };

/**
 * Debounces per-window verdicts so a seek ramp or a single transition never flickers the
 * indicator. Silent windows (paused, stopped) keep the last verdict.
 */
export class FidelityMonitor {
  private current = 'idle:false';
  private candidate = '';
  private run = 0;

  constructor(private readonly onChange: (fidelity: Fidelity, dithered: boolean) => void) {}

  push(w: FidelityWindow, route: FidelityRoute | null): void {
    const v = windowVerdict(w, route);
    if (v === 'idle') return;
    const dithered = v === 'processed' && w.ditheredFrames > 0;
    const key = `${v}:${dithered}`;
    if (key === this.candidate) this.run++;
    else {
      this.candidate = key;
      this.run = 1;
    }
    if (this.run >= HOLD[v] && key !== this.current) {
      this.current = key;
      this.onChange(v, dithered);
    }
  }

  /** Forget the verdict (new device or engine). */
  reset(): void {
    this.current = 'idle:false';
    this.candidate = '';
    this.run = 0;
    this.onChange('idle', false);
  }
}
