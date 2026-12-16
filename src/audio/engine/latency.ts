import type { LatencyBreakdown, LatencyStage } from './protocol';

/**
 * The real-time signal chain, in order. VELIQ is a pure playback path: nothing
 * Tone and EQ are bypassed exactly when flat; convolution applies an explicitly
 * loaded room/device impulse; normalization and the limiter retain their roles.
 *
 * A stage that is not active contributes nothing (no placeholder processing, no fake latency).
 */
export const SIGNAL_CHAIN = [
  { id: 'tone', label: 'Tone & balance (bit-exact bypass when flat)', phase: 1 },
  { id: 'eq', label: 'Parametric EQ (bit-exact bypass when flat, no latency)', phase: 1 },
  { id: 'convolution', label: 'Partitioned FIR convolution (128-sample hop)', phase: 1 },
  { id: 'normalize', label: 'Clean normalize gain (never into the limiter)', phase: 1 },
  { id: 'truePeakLimiter', label: 'True-Peak Limiter — safety net (4× oversampled, look-ahead)', phase: 1 },
] as const;

/** Highest phase whose stages exist in the engine (anything later is shown as planned). */
export const IMPLEMENTED_THROUGH_PHASE = 4;

export type ChainStageId = (typeof SIGNAL_CHAIN)[number]['id'];

export interface ActiveStage {
  id: ChainStageId;
  samples: number;
}

/**
 * Builds the latency breakdown in canonical chain order. The A/B raw path is
 * delayed by `totalSamples`, so every algorithmic delay is compensated automatically.
 */
export function buildLatency(active: ActiveStage[]): LatencyBreakdown {
  const stages: LatencyStage[] = [];
  for (const def of SIGNAL_CHAIN) {
    const a = active.find((s) => s.id === def.id);
    if (a) stages.push({ stage: def.label, samples: a.samples });
  }
  const unknown = active.filter((a) => !SIGNAL_CHAIN.some((d) => d.id === a.id));
  if (unknown.length) throw new Error(`Unknown chain stage(s): ${unknown.map((u) => u.id).join(', ')}`);
  return { stages, totalSamples: stages.reduce((s, x) => s + x.samples, 0) };
}

export function samplesToMs(samples: number, sampleRate: number): number {
  return (samples / sampleRate) * 1000;
}
