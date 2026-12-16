import { useEngineStore, type EngineState } from './engine.store';
import { setSavedChain, useFidelityStore } from './fidelity.store';

type ChainState = Pick<EngineState, 'normalize' | 'loudness' | 'tone' | 'eq' | 'crossfeed' | 'convolution' | 'ab' | 'native'>;

/** True when no sound setting asks the engine to change the signal. */
export function isNeutralChain(st: ChainState): boolean {
  const eqFlat = !st.eq.enabled || (st.eq.bands.length === 0 && st.eq.preampDb === 0);
  return (
    !st.normalize.enabled &&
    !st.loudness.enabled &&
    st.tone.bassDb === 0 &&
    st.tone.trebleDb === 0 &&
    st.tone.balance === 0 &&
    eqFlat &&
    st.crossfeed === 0 &&
    !(st.convolution.enabled && st.convolution.impulse) &&
    st.ab === 'processed' &&
    !(st.native?.upsample ?? false)
  );
}

const fmtDb = (db: number) => `${db > 0 ? '+' : ''}${db.toFixed(1)} dB`;

/** Why the output is not bit-perfect right now, in plain words (most significant first). */
export function processingReasons(st: EngineState, dithered: boolean): string[] {
  const n = st.native;
  const out: string[] = [];
  const container = st.track?.metadata.container;
  if (container === 'dsf' || container === 'dff') out.push(`${st.track?.metadata.codec ?? 'DSD'} converted to PCM${n?.sourceRate ? ` at ${n.sourceRate / 1000} kHz` : ''}`);
  if (n?.converted) out.push(`sample-rate converted ${n.sourceRate} → ${n.streamRate} Hz (the device cannot run the file’s rate)`);
  else if (n?.upsampled) out.push(`upsampled ${n.upsampleFactor}× to ${n.streamRate} Hz`);
  if (st.normalize.enabled && st.normalize.gainDb !== 0) out.push(`normalize ${fmtDb(st.normalize.gainDb)}`);
  if (!n?.hwVolume && st.volumeDb !== 0) out.push(`digital volume ${fmtDb(st.volumeDb)} (the device has no volume control of its own)`);
  if (st.loudness.enabled && (st.loudness.bassDb !== 0 || st.loudness.trebleDb !== 0)) out.push('loudness compensation');
  if (st.tone.bassDb !== 0 || st.tone.trebleDb !== 0 || st.tone.balance !== 0) out.push('tone / balance');
  if (st.eq.enabled && (st.eq.bands.length > 0 || st.eq.preampDb !== 0)) out.push('parametric EQ');
  if (st.crossfeed !== 0) out.push('crossfeed');
  if (st.convolution.enabled && st.convolution.impulse) out.push('convolution');
  if (st.ab === 'raw' && st.staging.rawGainDb !== 0) out.push(`level-matched raw path ${fmtDb(st.staging.rawGainDb)}`);
  if (st.limiterEnabled && st.staging.limitingDb < 0) out.push('true-peak limiter reducing');
  if (dithered) out.push(`requantized to ${n?.deviceBits || 24}-bit with TPDF dither`);
  return out;
}

/** True while enter/leave (or the lock) is changing settings itself. */
let applying = false;
/** Upsampling-off was requested in this mode; the route update that confirms it may lag. */
let upsampleOffRequested = false;

/** Neutral, treating upsampling as off once its switch-off has been requested. */
function settled(st: ChainState): boolean {
  return isNeutralChain(upsampleOffRequested && st.native ? { ...st, native: { ...st.native, upsample: false } } : st);
}

/** Switch off every setting that changes the signal. */
async function neutralize(): Promise<void> {
  const st = useEngineStore.getState();
  if (st.ab !== 'processed') st.setAb('processed');
  if (st.normalize.enabled) st.setNormalize({ enabled: false });
  if (st.loudness.enabled) st.setLoudness({ enabled: false });
  if (st.tone.bassDb !== 0 || st.tone.trebleDb !== 0 || st.tone.balance !== 0) st.setTone({ bassDb: 0, trebleDb: 0, balance: 0 });
  if (st.eq.enabled) st.setEqEnabled(false);
  if (st.crossfeed !== 0) st.setCrossfeed(0);
  if (st.convolution.enabled) st.setConvolution(st.convolution.impulse, false, st.convolution.wet, st.convolution.name);
  if (st.native?.upsample && !upsampleOffRequested) {
    upsampleOffRequested = true;
    await st.setUpsample(false);
  }
}

/** Turn off everything that changes the signal (remembering it), so the file reaches the DAC untouched. */
export async function enterBitPerfect(): Promise<void> {
  const st = useEngineStore.getState();
  if (isNeutralChain(st)) return;
  // Already in Bit-perfect mode: keep the settings saved when it was switched on.
  if (!useFidelityStore.getState().saved) setSavedChain({
    normalize: st.normalize.enabled,
    loudness: st.loudness.enabled,
    tone: { ...st.tone },
    eq: st.eq.enabled,
    crossfeed: st.crossfeed,
    convolution: st.convolution.enabled,
    upsample: st.native?.upsample ?? false,
    ab: st.ab,
  });
  applying = true;
  try {
    await neutralize();
  } finally {
    applying = false;
  }
}

/**
 * The lock: while Bit-perfect mode is on, anything that switches processing back on (a device
 * profile loading its EQ, the remote EQ, a preset) is switched off again at once. The controls
 * themselves are disabled in the UI (see `useBitPerfectLocked`).
 */
let enforcing = false;
useEngineStore.subscribe((st) => {
  if (!st.native?.upsample) upsampleOffRequested = false; // confirmed off (or never on)
  if (applying || enforcing || !useFidelityStore.getState().saved || settled(st)) return;
  enforcing = true;
  void neutralize().finally(() => {
    enforcing = false;
  });
});

/** Bit-perfect mode is on: sound settings that change the signal are locked. */
export function useBitPerfectLocked(): boolean {
  return useFidelityStore((s) => s.saved !== null);
}

/** Why a locked control is disabled (for its title). */
export const LOCKED_HINT = 'Off in Bit-perfect mode. Switch Bit-perfect mode off (Settings → Output, or the player bar) to change it.';

/** Bring back the settings Bit-perfect mode turned off. */
export async function leaveBitPerfect(): Promise<void> {
  const saved = useFidelityStore.getState().saved;
  if (!saved) return;
  setSavedChain(null);
  upsampleOffRequested = false;
  const st = useEngineStore.getState();
  if (saved.normalize) st.setNormalize({ enabled: true });
  if (saved.loudness) st.setLoudness({ enabled: true });
  st.setTone(saved.tone);
  if (saved.eq) st.setEqEnabled(true);
  if (saved.crossfeed !== 0) st.setCrossfeed(saved.crossfeed);
  if (saved.convolution && st.convolution.impulse) st.setConvolution(st.convolution.impulse, true, st.convolution.wet, st.convolution.name);
  if (saved.ab !== 'processed') st.setAb(saved.ab);
  if (saved.upsample && st.native && !st.native.upsample) await st.setUpsample(true);
}

/**
 * Bit-perfect mode as one switch. It is on while settings are saved for restoring (until it is
 * switched off, whatever changes meanwhile), or when nothing in the chain changes the signal.
 */
export function useBitPerfectMode(): { on: boolean; canRestore: boolean; toggle(): Promise<void> } {
  const neutral = useEngineStore(isNeutralChain);
  const canRestore = useFidelityStore((s) => s.saved !== null);
  const on = canRestore || neutral;
  return {
    on,
    canRestore,
    toggle: () => (canRestore ? leaveBitPerfect() : on ? Promise.resolve() : enterBitPerfect()),
  };
}
