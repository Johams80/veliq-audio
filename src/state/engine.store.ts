import { autoPreampDb, eqResponseDb, logFreqs, EQ_MAX_BANDS, type EqBand } from '../audio/dsp/parametricEq';
import { EQ_PRESETS } from '../audio/dsp/eqPresets';
import { loudnessShelves } from '../audio/dsp/loudnessCompensation';
import type { CrossfeedLevel } from '../audio/dsp/crossfeed';
import type { ImpulseResponse } from '../audio/dsp/convolution';
import { loadImpulseResponse, saveImpulseResponse } from './impulseStorage';
import { create } from 'zustand';
import { APP_CONFIG, type FftSize, type RouteProfileId } from '../config/app.config';
import { detectCapabilities, probeCapabilityEnv, type Capability } from '../audio/capabilities';
import type { AnalysisResult, LoadedTrackInfo, SignalPath } from '../audio/engine/AudioEngineAdapter';
import { getEngine } from '../audio/engine/engineInstance';
import type { AbMode } from '../audio/engine/protocol';
import { decideRoute } from '../audio/routing/autoSwitch';
import { listOutputs, nativeDevices, onDeviceChange, requestDeviceLabels, type OutputDevice } from '../audio/routing/deviceManager';
import { clamp } from '../audio/dsp/units';
import { computeGainStaging, type NormalizeMode } from '../audio/engine/gainStaging';
import { diagnostics } from '../audio/diagnostics/diagnostics';
import { invoke, isTauri, listen, nativeOutput, onNativeOutput, type NativeOutputInfo } from '../platform/tauri';
import { getLibraryIndex, useLibraryStore, type LibraryItem } from './library.store';
import { loadPersisted, savePersisted } from './persist';

export type TransportStatus = 'empty' | 'loading' | 'ready' | 'playing' | 'paused';

export interface RouteLogEntry {
  at: number;
  message: string;
}

/**
 * Low-rate, authoritative engine state. High-rate telemetry (meters, spectrum,
 * playhead) is NEVER stored here — canvases read it from the engine directly.
 */
export interface EngineState {
  status: TransportStatus;
  track: LoadedTrackInfo | null;
  analysis: AnalysisResult | null;
  error: string | null;
  ab: AbMode;
  volumeDb: number;
  limiterEnabled: boolean;
  ceilingDbtp: number;
  fftSize: FftSize;
  loop: { a: number | null; b: number | null; enabled: boolean };
  signalPath: SignalPath | null;
  capabilities: Capability[];
  devices: OutputDevice[];
  labelsAvailable: boolean;
  selectedSink: string;
  autoSwitch: boolean;
  /** Output buffer requested from the browser, ms (0 = 'playback'). */
  outputBufferMs: number;
  /** Native app: the output's own report (device, rates, exclusive state); null in a browser. */
  native: NativeOutputInfo | null;
  /** Native app (macOS): exclusive (hog) output requested. */
  exclusive: boolean;
  setExclusive(on: boolean): Promise<void>;
  setUpsample(on: boolean): Promise<void>;
  setOutputBuffer(ms: number): Promise<void>;
  activeProfile: RouteProfileId | null;
  routeLog: RouteLogEntry[];
  tone: { bassDb: number; trebleDb: number; balance: number };
  /** Parametric EQ. `preampDb` is the manual value; with `autoPreamp` the applied pre-amp is computed. */
  eq: { enabled: boolean; bands: UiEqBand[]; preampDb: number; autoPreamp: boolean; preset: string | null; presetName: string | null; selected: number | null };
  /** Headphone crossfeed level (remembered per device with the EQ). */
  crossfeed: CrossfeedLevel;
  convolution: { impulse: ImpulseResponse | null; enabled: boolean; wet: number; name: string | null };
  /** Loudness compensation (ISO 226) following the volume knob; bassDb/trebleDb are what it applies now. */
  loudness: { enabled: boolean; refPhon: number; bassDb: number; trebleDb: number };
  userPresets: UserPreset[];
  /** Remember EQ and crossfeed per output device. */
  perDevice: boolean;
  deviceKey: string | null;
  profiles: Record<string, DeviceProfile>;
  /** gainDb = normalize gain actually applied (always clean: never past the song's true-peak headroom). */
  normalize: { enabled: boolean; mode: NormalizeMode; targetLufs: number; gainDb: number };
  /** Measurement-driven clean gain staging (see audio/engine/gainStaging.ts). */
  staging: {
    levelMatch: boolean;
    rawGainDb: number;
    sourceLufs: number | null;
    samplePeakDbfs: number | null;
    /** From the full analysis; null until it has run. */
    truePeakDbtp: number | null;
    clippedSamples: number;
    clipEvents: number;
    expectedLufs: number | null;
    expectedPeakDbtp: number | null;
    /** The song was too dynamic to reach the target without limiting; it plays below target, untouched. */
    headroomLimited: boolean;
    /** Estimated reduction from known source peak and configured gain. */
    limitingDb: number;
  };

  /** With `crossfadeSec`, the new track starts at once, overlapping the playing one. */
  loadItem(item: LibraryItem, opts?: { crossfadeSec?: number }): Promise<void>;
  togglePlay(): Promise<void>;
  pause(): void;
  seek(sec: number): void;
  markLoop(which: 'a' | 'b'): void;
  toggleLoop(): void;
  clearLoop(): void;
  setAb(mode: AbMode): void;
  enableSourceDirect(): Promise<void>;
  setVolumeDb(db: number): void;
  setLimiterEnabled(enabled: boolean): void;
  setCeilingDbtp(db: number): void;
  setFftSize(size: FftSize): void;
  refreshCapabilities(): void;
  refreshDevices(): Promise<void>;
  requestLabels(): Promise<void>;
  selectSink(id: string): Promise<void>;
  setAutoSwitch(on: boolean): void;
  startRouteWatcher(): () => void;
  /** Load and start playing a library item. */
  playItem(item: LibraryItem): Promise<void>;
  /** Skip forward/back through the queue (Previous restarts the track after 3 s). */
  skip(dir: 1 | -1): Promise<void>;
  setTone(t: Partial<EngineState['tone']>): void;
  setEqEnabled(on: boolean): void;
  setCrossfeed(level: CrossfeedLevel): void;
  setConvolution(impulse: ImpulseResponse | null, enabled: boolean, wet: number, name?: string | null): void;
  setLoudness(l: Partial<{ enabled: boolean; refPhon: number }>): void;
  saveUserPreset(name: string): void;
  deleteUserPreset(id: string): void;
  loadUserPreset(id: string): void;
  /** Load a device correction (e.g. from AutoEq or an imported measurement filter file) into the EQ. */
  applyCorrection(name: string, bands: EqBand[], preampDb: number): void;
  setPerDevice(on: boolean): void;
  forgetProfile(key: string): void;
  addEqBand(b?: Partial<EqBand>): void;
  updateEqBand(id: number, b: Partial<EqBand>): void;
  removeEqBand(id: number): void;
  selectEqBand(id: number | null): void;
  setEqPreamp(db: number): void;
  setEqAutoPreamp(on: boolean): void;
  applyRemoteEq(payload: RemoteEqPayload): void;
  loadEqPreset(id: string): void;
  setNormalize(n: Partial<Pick<EngineState['normalize'], 'enabled' | 'mode' | 'targetLufs'>>): void;
  applyNormalize(): void;
  setStaging(s: Partial<Pick<EngineState['staging'], 'levelMatch'>>): void;
}

export const NORMALIZE_LIMITS = { minLufs: -24, maxLufs: -8, maxBoostDb: 12, maxCutDb: -24 };
// v2: default normalize target changed to −10 LUFS and ceilings became presets.
export type UiEqBand = EqBand & { id: number };
export interface RemoteEqPayload { enabled: boolean; bands: EqBand[]; preampDb: number; autoPreamp: boolean; presetName: string | null }
/** EQ as saved (no UI ids). */
export interface SavedEq {
  enabled: boolean;
  bands: EqBand[];
  preampDb: number;
  autoPreamp: boolean;
  preset: string | null;
  presetName?: string | null;
}
export interface UserPreset {
  id: string;
  name: string;
  bands: EqBand[];
  preampDb: number;
  autoPreamp: boolean;
}
export interface DeviceProfile {
  eq: SavedEq;
  crossfeed: CrossfeedLevel;
}

/**
 * Measured playback true peak of upsampled tracks, per song and factor ("<library key>@<factor>").
 * With upsampling on, normalize must use the peak of the upsampled signal (it can sit slightly
 * above the file's); remembering it lets later plays start immediately with the exact gain.
 */
const playbackPeaks: Record<string, number> = loadPersisted('playbackPeaks.v1', {} as Record<string, number>);
const peakKey = (itemKey: string, factor: number) => `${itemKey}@${factor}`;
let currentItemKey: string | null = null;
function rememberPlaybackPeak(itemKey: string, factor: number, dbtp: number): void {
  const k = peakKey(itemKey, factor);
  if (playbackPeaks[k] === dbtp) return;
  delete playbackPeaks[k]; // re-insert as newest
  playbackPeaks[k] = dbtp;
  const keys = Object.keys(playbackPeaks);
  for (const old of keys.slice(0, Math.max(0, keys.length - 5000))) delete playbackPeaks[old];
  savePersisted('playbackPeaks.v1', playbackPeaks);
}

const listening = loadPersisted('listening.v1', {
  crossfeed: 0 as CrossfeedLevel,
  convolution: { enabled: false, wet: 1, name: null as string | null },
  loudness: { enabled: true, refPhon: 80 },
  /** Set once the listener's own loudness choice has been saved (see the store's initial state). */
  loudnessChoice: false,
  userPresets: [] as UserPreset[],
  perDevice: true,
  profiles: {} as Record<string, DeviceProfile>,
});

let nextBandId = 1;
/** Set by the store: switch EQ/crossfeed profile to an output device. */
let deviceSwitch: (key: string) => void = () => undefined;
/** Set by the store: level loudness compensation currently adds to the volume (dB). */
let loudnessComp: () => number = () => 0;

function clampBand(b: UiEqBand): UiEqBand {
  return {
    ...b,
    freq: Math.min(20000, Math.max(20, b.freq)),
    gainDb: Math.min(12, Math.max(-12, b.gainDb)),
    q: Math.min(24, Math.max(0.1, b.q)),
  };
}

/** The pre-amp actually applied: auto keeps the EQ's peak boost at 0 dB. */
export function effectivePreamp(eq: EngineState['eq']): number {
  return eq.autoPreamp ? autoPreampDb(eq.bands) : eq.preampDb;
}

const PEAK_GRID = logFreqs(160);
/** Highest level the EQ (with its pre-amp) adds anywhere, dB ≥ 0. */
function eqPeakDb(eq: EngineState['eq']): number {
  if (!eq.enabled || (!eq.bands.length && eq.preampDb === 0)) return 0;
  return Math.max(0, ...eqResponseDb(eq.bands, effectivePreamp(eq), PEAK_GRID));
}

const sound = loadPersisted('sound.v2', {
  levelMatch: APP_CONFIG.audio.gainStaging.defaultLevelMatch as boolean,
  tone: { bassDb: 0, trebleDb: 0, balance: 0 },
  eq: { enabled: true, bands: [] as EqBand[], preampDb: 0, autoPreamp: false, preset: 'flat' as string | null },
  normalize: { enabled: false, mode: APP_CONFIG.audio.normalize.defaultMode as NormalizeMode, targetLufs: APP_CONFIG.audio.normalize.defaultTargetLufs as number },
  limiterEnabled: APP_CONFIG.audio.limiter.defaultEnabled as boolean,
  ceilingDbtp: APP_CONFIG.audio.limiter.defaultCeilingDbtp as number,
});

const A = APP_CONFIG.audio;
const EMPTY_STAGING: EngineState['staging'] = {
  levelMatch: true,
  rawGainDb: 0,
  sourceLufs: null,
  samplePeakDbfs: null,
  truePeakDbtp: null,
  clippedSamples: 0,
  clipEvents: 0,
  expectedLufs: null,
  expectedPeakDbtp: null,
  headroomLimited: false,
  limitingDb: 0,
};

/** Normalize is on but the measurement its mode needs has not arrived yet (it applies 0 dB meanwhile). */
function normalizeIsWaiting(st: Pick<EngineState, 'normalize' | 'staging' | 'limiterEnabled'>): boolean {
  if (!st.normalize.enabled) return false;
  if (st.normalize.mode === 'target') return st.staging.sourceLufs === null || (!st.limiterEnabled && st.staging.truePeakDbtp === null);
  return st.staging.truePeakDbtp === null;
}

function computeTrackStaging(
  st: Pick<EngineState, 'normalize' | 'staging' | 'tone' | 'eq' | 'ceilingDbtp' | 'limiterEnabled'>,
  sourceLufs: number | null,
  truePeakDbtp: number | null,
) {
  return computeGainStaging({
    mode: st.normalize.mode,
    sourceLufs,
    truePeakDbtp,
    normalize: st.normalize.enabled,
    targetLufs: st.normalize.targetLufs,
    ceilingDbtp: st.limiterEnabled ? st.ceilingDbtp : 0,
    toneBoostDb: Math.max(0, st.tone.bassDb, st.tone.trebleDb) + eqPeakDb(st.eq),
    levelMatch: st.staging.levelMatch,
    limiterOn: st.limiterEnabled,
  });
}

/** Recent track load times (decode + scan), so a crossfade can start loading early enough. */
let loadLeadSec = 1.5;
function noteLoadTime(ms: number): void {
  loadLeadSec = Math.min(8, Math.max(0.5, loadLeadSec * 0.6 + (ms / 1000) * 0.4));
}
function currentSeconds(): number {
  const t = getEngine().telemetry();
  return t.positionSamples() / t.sampleRate();
}

export const useEngineStore = create<EngineState>()((set, get) => {
  const log = (message: string) => set((s) => ({ routeLog: [{ at: Date.now(), message }, ...s.routeLog].slice(0, 50) }));
  const pushLoop = () => {
    const { loop } = get();
    if (loop.a !== null && loop.b !== null) getEngine().setLoop(loop.a, loop.b, loop.enabled);
    else getEngine().setLoop(0, 0, false);
  };

  /** Send the EQ to the engine (bypassed when off), refresh the limiting estimate, save. */
  const savedEq = (eq: EngineState['eq']): SavedEq => ({
    enabled: eq.enabled,
    bands: eq.bands.map(({ id: _id, ...b }) => b),
    preampDb: eq.preampDb,
    autoPreamp: eq.autoPreamp,
    preset: eq.preset,
    presetName: eq.presetName,
  });
  let listeningTimer: ReturnType<typeof setTimeout> | null = null;
  let soundTimer: ReturnType<typeof setTimeout> | null = null;
  const writeListeningNow = () => {
    if (listeningTimer !== null) {
      clearTimeout(listeningTimer);
      listeningTimer = null;
    }
    const { crossfeed, convolution, loudness, userPresets, perDevice, profiles } = get();
    savePersisted('listening.v1', { crossfeed, convolution: { enabled: convolution.enabled, wet: convolution.wet, name: convolution.name }, loudness: { enabled: loudness.enabled, refPhon: loudness.refPhon }, loudnessChoice: true, userPresets, perDevice, profiles });
  };
  const persistListening = () => {
    if (listeningTimer !== null) clearTimeout(listeningTimer);
    listeningTimer = setTimeout(writeListeningNow, 250);
  };
  /** Store the current EQ + crossfeed as this output's profile. */
  const rememberProfile = () => {
    const { perDevice, deviceKey, eq, crossfeed, profiles } = get();
    if (!perDevice || !deviceKey) return;
    set({ profiles: { ...profiles, [deviceKey]: { eq: savedEq(eq), crossfeed } } });
  };

  /** Loudness compensation for the current knob: shelves, and the level they move to the volume. */
  const loudnessNow = () => {
    const { loudness, volumeDb } = get();
    if (!loudness.enabled || volumeDb <= A.volume.minDb) return { bassDb: 0, trebleDb: 0, bands: [] as EqBand[], comp: 0 };
    const sh = loudnessShelves(volumeDb, loudness.refPhon);
    return { ...sh, comp: Math.max(sh.bassDb, sh.trebleDb) };
  };

  /**
   * Volume sent to the engine: the knob, plus the level loudness compensation took out of the
   * samples (its shelves run with a matching negative pre-amp, so they never add digital peaks;
   * the boost is made with the volume instead: the device's own control when it has one).
   */
  const applyVolume = () => {
    const v = get().volumeDb;
    const comp = loudnessNow().comp;
    getEngine().setVolumeDb(v <= A.volume.minDb ? -Infinity : Math.min(A.volume.maxDb, v + comp));
  };

  /** Send the EQ (user bands + loudness shelves) to the engine, refresh estimates, save. */
  const applyEq = () => {
    const { eq } = get();
    const ld = loudnessNow();
    const bands = [...(eq.enabled ? eq.bands.map(({ id: _id, ...b }) => b) : []), ...ld.bands];
    getEngine().setEq(bands, (eq.enabled ? effectivePreamp(eq) : 0) - ld.comp);
    if (isTauri()) void invoke('remote_publish_eq', { eq: { enabled: eq.enabled, bands: eq.bands.map(({ id: _id, ...band }) => band), preampDb: eq.preampDb, autoPreamp: eq.autoPreamp, presetName: eq.presetName } }).catch(() => undefined);
    set({ loudness: { ...get().loudness, bassDb: ld.bassDb, trebleDb: ld.trebleDb } });
    applyVolume();
    get().applyNormalize();
    rememberProfile();
    persistSound();
    persistListening();
  };

  /** Switch to a device's saved profile (or keep the current settings for a new device). */
  const useDevice = (key: string) => {
    if (key === get().deviceKey) return;
    set({ deviceKey: key });
    const prof = get().perDevice ? get().profiles[key] : undefined;
    if (prof) {
      const e = prof.eq;
      set({
        eq: { ...get().eq, enabled: e.enabled, bands: e.bands.map((b) => ({ ...b, id: nextBandId++ })), preampDb: e.preampDb, autoPreamp: e.autoPreamp, preset: e.preset, presetName: e.presetName ?? null, selected: null },
        crossfeed: prof.crossfeed,
      });
      getEngine().setCrossfeed(prof.crossfeed);
      log(`EQ and crossfeed for “${key}” loaded.`);
    }
    applyEq();
  };

  const writeSoundNow = () => {
    if (soundTimer !== null) {
      clearTimeout(soundTimer);
      soundTimer = null;
    }
    const { tone, eq, normalize, limiterEnabled, ceilingDbtp, staging } = get();
    savePersisted('sound.v2', {
      levelMatch: staging.levelMatch,
      tone,
      eq: { enabled: eq.enabled, bands: eq.bands.map(({ id: _id, ...b }) => b), preampDb: eq.preampDb, autoPreamp: eq.autoPreamp, preset: eq.preset },
      normalize: { enabled: normalize.enabled, mode: normalize.mode, targetLufs: normalize.targetLufs },
      limiterEnabled,
      ceilingDbtp,
    });
  };
  const persistSound = () => {
    if (soundTimer !== null) clearTimeout(soundTimer);
    soundTimer = setTimeout(writeSoundNow, 250);
  };
  if (typeof window !== 'undefined') {
    window.addEventListener('pagehide', () => {
      if (soundTimer !== null) writeSoundNow();
      if (listeningTimer !== null) writeListeningNow();
    });
  }

  /** Exclusive output that auto-switching took for an HDMI route (released when the route changes). */
  let autoExclusive = false;
  const applyRoute = () => {
    const { devices, selectedSink, autoSwitch, activeProfile } = get();
    const engine = getEngine();
    const exclusiveSupported = engine.kind === 'tauri-native' && nativeOutput()?.exclusiveSupported === true;
    const decision = decideRoute(devices, selectedSink, exclusiveSupported);
    if (decision.profile === activeProfile) return;
    set({ activeProfile: decision.profile });
    if (autoSwitch && decision.limiterCeilingDbtp !== null) get().setCeilingDbtp(decision.limiterCeilingDbtp);
    if (autoSwitch && exclusiveSupported && engine.setExclusive) {
      const wants = decision.profile !== null && APP_CONFIG.routeProfiles[decision.profile].requestExclusive;
      if (wants && !engine.exclusiveRequested) {
        autoExclusive = true;
        void engine.setExclusive(true);
      } else if (!wants && autoExclusive) {
        autoExclusive = false;
        void engine.setExclusive(false);
      }
    }
    log(autoSwitch ? `Route → ${decision.reason}` : `Detected ${decision.reason} (auto-switch off)`);
  };

  deviceSwitch = useDevice;
  loudnessComp = () => loudnessNow().comp;

  return {
    status: 'empty',
    track: null,
    analysis: null,
    error: null,
    ab: 'processed',
    volumeDb: A.volume.defaultDb,
    limiterEnabled: sound.limiterEnabled,
    ceilingDbtp: sound.ceilingDbtp,
    fftSize: A.defaultFftSize as FftSize,
    loop: { a: null, b: null, enabled: false },
    signalPath: null,
    capabilities: [],
    devices: [],
    labelsAvailable: false,
    selectedSink: 'default',
    autoSwitch: true,
    outputBufferMs: getEngine().outputBuffer,
    native: nativeOutput(),
    exclusive: getEngine().exclusiveRequested ?? false,
    setUpsample: async (on) => {
      const engine = getEngine();
      if (!engine.setUpsample) return;
      await engine.setUpsample(on);
      set({ signalPath: engine.signalPath() });
      log(on ? 'Upsampling to the highest rate the device supports.' : 'Playing every file at its own rate.');
    },
    setExclusive: async (on) => {
      const engine = getEngine();
      if (!engine.setExclusive) return;
      autoExclusive = false; // a manual choice wins over auto-switching
      await engine.setExclusive(on);
      set({ exclusive: on, signalPath: engine.signalPath() });
      log(on ? 'Exclusive output requested.' : 'Exclusive output released.');
    },
    activeProfile: null,
    routeLog: [],
    tone: sound.tone,
    eq: {
      enabled: sound.eq?.enabled ?? true,
      bands: (sound.eq?.bands ?? []).slice(0, EQ_MAX_BANDS).map((b) => ({ ...b, id: nextBandId++ })),
      preampDb: sound.eq?.preampDb ?? 0,
      autoPreamp: sound.eq?.autoPreamp ?? false,
      preset: sound.eq?.preset ?? null,
      presetName: (sound.eq as SavedEq | undefined)?.presetName ?? null,
      selected: null,
    },
    crossfeed: listening.crossfeed,
    convolution: { impulse: null, enabled: listening.convolution?.enabled ?? false, wet: listening.convolution?.wet ?? 1, name: listening.convolution?.name ?? null },
    // Older builds saved "off" by default: those start with the richer default once; after
    // that the listener's own choice (e.g. off in Bit-perfect mode) is kept across launches.
    loudness: { enabled: listening.loudnessChoice ? listening.loudness.enabled !== false : true, refPhon: listening.loudness.refPhon, bassDb: 0, trebleDb: 0 },
    userPresets: listening.userPresets,
    perDevice: listening.perDevice,
    deviceKey: null,
    profiles: listening.profiles,
    normalize: { ...sound.normalize, mode: sound.normalize.mode === 'target' ? 'target' : 'maxClean', gainDb: 0 },
    staging: { ...EMPTY_STAGING, levelMatch: sound.levelMatch },

    loadItem: async (item, opts) => {
      const seq = ++loadSeq;
      const crossfadeSec = opts?.crossfadeSec ?? 0;
      if (crossfadeSec <= 0) crossfadedFrom = null;
      clearTransitionPlan(true);
      diagnostics.log('track', `open “${item.name}”${crossfadeSec > 0 ? ` (crossfade ${crossfadeSec} s)` : ''}`);
      const engine = getEngine();
      const prev = { analysis: get().analysis, loop: get().loop };
      // During a crossfade the current track keeps playing while the next one loads.
      if (crossfadeSec > 0) set({ error: null });
      else set({ status: 'loading', error: null, analysis: null, loop: { a: null, b: null, enabled: false } });
      // Playback starts after the first fraction of a second is decoded; the scan follows.
      // Normalize needs the song's peak (and loudness) before the first sample: use the measurements
      // kept from an earlier play, or decode the whole file first when there are none yet.
      const lib = useLibraryStore.getState();
      const cachedPeak = lib.truePeaks[item.key];
      const cachedLufs = lib.loudness[item.key];
      const hasCache = Number.isFinite(cachedPeak) && Number.isFinite(cachedLufs);
      // With upsampling on, normalize uses the upsampled signal's own peak: also needs to be known.
      const nat = get().native;
      const upsampling = Boolean(nat?.upsample);
      const hasPlaybackPeak = !upsampling || (nat ? Number.isFinite(playbackPeaks[peakKey(item.key, nat.upsampleFactor)]) : false);
      const fullDecode = get().normalize.enabled && !(hasCache && hasPlaybackPeak);
      try {
        const started = Date.now();
        const track = await engine.load(
          item.file,
          crossfadeSec > 0 || fullDecode || item.cue
            ? { ...(crossfadeSec > 0 ? { crossfadeSec } : {}), fullDecode, ...(item.cue ? { region: item.cue } : {}) }
            : undefined,
        );
        if (seq !== loadSeq) return;
        currentItemKey = item.key;
        noteLoadTime(Date.now() - started);
        useLibraryStore.getState().setCurrent(item.id);
        const { tone } = get();
        engine.setTone(tone.bassDb, tone.trebleDb, tone.balance);
        applyEq();
        engine.setCrossfeed(get().crossfeed);
        const convolution = get().convolution;
        engine.setConvolution(convolution.impulse, convolution.wet, convolution.enabled);
        engine.setLimiter(get().limiterEnabled, get().ceilingDbtp);
        const scan = track.scan;
        const cached = !scan && hasCache;
        set({
          track,
          status: crossfadeSec > 0 ? 'playing' : 'ready',
          ...(crossfadeSec > 0 ? { analysis: null, loop: { a: null, b: null, enabled: false } } : {}),
          signalPath: engine.signalPath(),
          staging: {
            ...get().staging,
            truePeakDbtp: scan ? scan.truePeakDbtp : cached ? (cachedPeak ?? null) : null,
            sourceLufs: scan ? scan.integratedLufs : cached ? (cachedLufs ?? null) : null,
            samplePeakDbfs: scan ? scan.samplePeakDbfs : null,
            clippedSamples: scan?.clippedSamples ?? 0,
            clipEvents: scan?.clipEvents ?? 0,
          },
        });
        get().applyNormalize(); // staging from the pre-scan is in place before play
      } catch (err) {
        if (seq !== loadSeq) return;
        // The previous track is still loaded: keep its analysis and loop.
        const keepPlaying = crossfadeSec > 0 && engine.telemetry().isPlaying();
        set({ status: keepPlaying ? 'playing' : get().track ? (crossfadeSec > 0 ? 'paused' : 'ready') : 'empty', error: err instanceof Error ? err.message : String(err), ...(get().track ? prev : {}) });
      }
    },
    togglePlay: async () => {
      const { status } = get();
      const engine = getEngine();
      if (status === 'playing') {
        engine.pause();
        set({ status: 'paused' });
      } else if (status === 'ready' || status === 'paused') {
        get().applyNormalize();
        await engine.play();
        set({ status: 'playing', signalPath: engine.signalPath() });
      }
    },
    pause: () => {
      if (get().status !== 'playing') return;
      getEngine().pause();
      set({ status: 'paused' });
    },
    seek: (sec) => {
      const d = get().track?.durationSec ?? 0;
      crossfadedFrom = null;
      getEngine().seek(clamp(sec, 0, d));
    },
    markLoop: (which) => {
      const t = currentSeconds();
      const loop = { ...get().loop, [which]: t };
      if (loop.a !== null && loop.b !== null && loop.b < loop.a) [loop.a, loop.b] = [loop.b, loop.a];
      if (loop.a !== null && loop.b !== null) {
        loop.enabled = true;
        clearTransitionPlan(true);
      }
      set({ loop });
      pushLoop();
    },
    toggleLoop: () => {
      const { loop } = get();
      if (loop.a === null || loop.b === null) return;
      if (!loop.enabled) clearTransitionPlan(true);
      set({ loop: { ...loop, enabled: !loop.enabled } });
      pushLoop();
    },
    clearLoop: () => {
      set({ loop: { a: null, b: null, enabled: false } });
      pushLoop();
    },
    enableSourceDirect: async () => {
      get().setLoudness({ enabled: false });
      get().setStaging({ levelMatch: false });
      get().setAb('raw');
      if (get().native?.upsample) await get().setUpsample(false);
    },
    setAb: (mode) => {
      getEngine().setAb(mode);
      set({ ab: mode });
    },
    setVolumeDb: (db) => {
      lastLocalVolumeAt = Date.now();
      const v = clamp(db, A.volume.minDb, A.volume.maxDb);
      set({ volumeDb: v });
      if (!get().loudness.enabled) return applyVolume();
      // Loudness compensation follows the knob: resend the shelves when they move noticeably.
      const { bassDb, trebleDb } = loudnessNow();
      const cur = get().loudness;
      if (Math.abs(bassDb - cur.bassDb) >= 0.2 || Math.abs(trebleDb - cur.trebleDb) >= 0.2) applyEq();
      else applyVolume();
    },
    setLimiterEnabled: (enabled) => {
      getEngine().setLimiter(enabled, get().ceilingDbtp);
      set({ limiterEnabled: enabled });
      get().applyNormalize();
      persistSound();
    },
    setCeilingDbtp: (db) => {
      const c = clamp(db, A.limiter.minCeilingDbtp, A.limiter.maxCeilingDbtp);
      getEngine().setLimiter(get().limiterEnabled, c);
      set({ ceilingDbtp: c });
      get().applyNormalize();
      persistSound();
    },
    setFftSize: (size) => {
      if (!(A.fftSizes as readonly number[]).includes(size)) return;
      getEngine().setFftSize(size);
      set({ fftSize: size });
    },
    refreshCapabilities: () => set({ capabilities: detectCapabilities(probeCapabilityEnv(false)), signalPath: getEngine().signalPath() }),
    refreshDevices: async () => {
      try {
        const { devices, labelsAvailable } = await listOutputs();
        set({ devices, labelsAvailable });
        applyRoute();
      } catch (err) {
        log(`Device enumeration failed: ${err instanceof Error ? err.message : String(err)}`);
      }
    },
    requestLabels: async () => {
      const ok = await requestDeviceLabels();
      log(ok ? 'Device names granted by the browser.' : 'Device-name permission was declined; route detection stays limited.');
      await get().refreshDevices();
    },
    selectSink: async (id) => {
      try {
        await getEngine().setSink(id);
        set({ selectedSink: id });
        log(`Output device set via setSinkId.`);
        applyRoute();
      } catch (err) {
        set({ error: err instanceof Error ? err.message : String(err) });
      }
    },
    setOutputBuffer: async (ms) => {
      const engine = getEngine();
      engine.setOutputBuffer(ms);
      set({ outputBufferMs: engine.outputBuffer });
      diagnostics.log('output', `buffer → ${ms > 0 ? `${ms} ms` : engine.kind === 'tauri-native' ? 'native default' : 'playback (browser default)'}`);
      // The native engine reopens its stream itself, keeping the playback position.
      if (engine.kind === 'tauri-native') return;
      // Rebuild the audio graph now by reopening the current track where it was.
      const lib = useLibraryStore.getState();
      const item = lib.currentId ? getLibraryIndex(lib.items).byId.get(lib.currentId) : undefined;
      if (!item || !get().track) return;
      const at = currentSeconds();
      const wasPlaying = get().status === 'playing';
      if (wasPlaying) engine.pause();
      await get().loadItem(item);
      get().seek(at);
      if (wasPlaying) await get().togglePlay();
    },
    setAutoSwitch: (on) => {
      set({ autoSwitch: on, activeProfile: null });
      applyRoute();
    },
    playItem: async (item) => {
      await get().loadItem(item);
      if (get().track && get().status !== 'playing') await get().togglePlay();
    },
    skip: async (dir) => {
      const lib = useLibraryStore.getState();
      const wasPlaying = get().status === 'playing';
      if (dir === -1 && get().track && currentSeconds() > 3) {
        get().seek(0);
        return;
      }
      const item = dir === 1 ? lib.next() : lib.previous();
      if (!item) {
        if (dir === -1) get().seek(0);
        return;
      }
      await get().loadItem(item);
      if (wasPlaying) await get().togglePlay();
    },
    setEqEnabled: (on) => {
      set({ eq: { ...get().eq, enabled: on } });
      applyEq();
    },
    addEqBand: (b) => {
      const eq = get().eq;
      if (eq.bands.length >= EQ_MAX_BANDS) return;
      const band: UiEqBand = { kind: 'bell', freq: 1000, gainDb: 0, q: 1, enabled: true, ...b, id: nextBandId++ };
      set({ eq: { ...eq, bands: [...eq.bands, band].sort((x, y) => x.freq - y.freq), preset: null, presetName: null, selected: band.id } });
      applyEq();
    },
    updateEqBand: (id, b) => {
      const eq = get().eq;
      const bands = eq.bands.map((x) => (x.id === id ? clampBand({ ...x, ...b }) : x));
      set({ eq: { ...eq, bands, preset: null, presetName: null } });
      applyEq();
    },
    removeEqBand: (id) => {
      const eq = get().eq;
      set({ eq: { ...eq, bands: eq.bands.filter((x) => x.id !== id), preset: null, presetName: null, selected: eq.selected === id ? null : eq.selected } });
      applyEq();
    },
    selectEqBand: (id) => set({ eq: { ...get().eq, selected: id } }),
    setEqPreamp: (db) => {
      set({ eq: { ...get().eq, preampDb: clamp(db, -24, 6), autoPreamp: false } });
      applyEq();
    },
    setEqAutoPreamp: (on) => {
      set({ eq: { ...get().eq, autoPreamp: on } });
      applyEq();
    },
    applyRemoteEq: (payload) => {
      const bands = payload.bands.slice(0, EQ_MAX_BANDS).map((band) => clampBand({ ...band, id: nextBandId++ }));
      set({ eq: { ...get().eq, enabled: payload.enabled, bands, preampDb: clamp(payload.preampDb, -24, 6), autoPreamp: payload.autoPreamp, preset: null, presetName: payload.presetName, selected: null } });
      applyEq();
      log('Parametric EQ updated from the paired remote.');
    },
    loadEqPreset: (id) => {
      const p = EQ_PRESETS.find((x) => x.id === id);
      if (!p) return;
      set({ eq: { ...get().eq, enabled: true, bands: p.bands.map((b) => ({ ...b, id: nextBandId++ })), preset: id, presetName: p.label, selected: null } });
      applyEq();
    },
    setCrossfeed: (level) => {
      getEngine().setCrossfeed(level);
      set({ crossfeed: level });
      rememberProfile();
      persistListening();
    },
    setConvolution: (impulse, enabled, wet, name = get().convolution.name) => {
      const current = { impulse, enabled: enabled && impulse !== null, wet: clamp(wet, 0, 1), name: impulse ? name : null };
      set({ convolution: current });
      getEngine().setConvolution(current.impulse, current.wet, current.enabled);
      void saveImpulseResponse(impulse);
      persistListening();
      log(impulse ? `${current.enabled ? 'Enabled' : 'Loaded'} convolution correction “${name ?? 'Impulse response'}”.` : 'Cleared convolution correction.');
    },
    setLoudness: (l) => {
      const cur = get().loudness;
      set({ loudness: { ...cur, ...l, refPhon: clamp(l.refPhon ?? cur.refPhon, 60, 90) } });
      applyEq();
      // This is a user-facing preference; commit it immediately so a fast app close
      // cannot discard the toggle while the general listening save is debounced.
      writeListeningNow();
    },
    saveUserPreset: (name) => {
      const eq = get().eq;
      const clean = name.trim().slice(0, 40) || 'My preset';
      // Saving under an existing name updates that preset in place.
      const existing = get().userPresets.find((p) => p.name.toLowerCase() === clean.toLowerCase());
      const id = existing?.id ?? `user:${Date.now().toString(36)}`;
      const preset: UserPreset = { id, name: clean, bands: eq.bands.map(({ id: _id, ...b }) => b), preampDb: eq.preampDb, autoPreamp: eq.autoPreamp };
      const userPresets = existing ? get().userPresets.map((p) => (p.id === id ? preset : p)) : [...get().userPresets, preset];
      set({ userPresets, eq: { ...eq, preset: id, presetName: preset.name } });
      rememberProfile();
      persistSound();
      persistListening();
      log(`Saved EQ preset “${preset.name}”.`);
    },
    deleteUserPreset: (id) => {
      const eq = get().eq;
      set({ userPresets: get().userPresets.filter((p) => p.id !== id), eq: eq.preset === id ? { ...eq, preset: null, presetName: null } : eq });
      persistListening();
    },
    loadUserPreset: (id) => {
      const p = get().userPresets.find((x) => x.id === id);
      if (!p) return;
      set({ eq: { ...get().eq, enabled: true, bands: p.bands.map((b) => ({ ...b, id: nextBandId++ })), preampDb: p.preampDb, autoPreamp: p.autoPreamp, preset: id, presetName: p.name, selected: null } });
      applyEq();
    },
    applyCorrection: (name, bands, preampDb) => {
      // The correction's own pre-amp keeps its boosts from adding level.
      set({
        eq: { ...get().eq, enabled: true, bands: bands.slice(0, EQ_MAX_BANDS).map((b) => clampBand({ ...b, id: nextBandId++ })), preampDb: clamp(preampDb, -24, 6), autoPreamp: false, preset: `autoeq:${name}`, presetName: name, selected: null },
      });
      applyEq();
      log(`Device correction “${name}” loaded into the EQ.`);
    },
    setPerDevice: (on) => {
      set({ perDevice: on });
      if (on) rememberProfile();
      persistListening();
    },
    forgetProfile: (key) => {
      const { [key]: _gone, ...rest } = get().profiles;
      set({ profiles: rest });
      persistListening();
    },
    setTone: (t) => {
      const tone = { ...get().tone, ...t };
      tone.bassDb = clamp(tone.bassDb, -12, 12);
      tone.trebleDb = clamp(tone.trebleDb, -12, 12);
      tone.balance = clamp(tone.balance, -1, 1);
      getEngine().setTone(tone.bassDb, tone.trebleDb, tone.balance);
      set({ tone });
      get().applyNormalize(); // refreshes the limiting estimate (a boost never lowers the gain)
      persistSound();
    },
    setNormalize: (n) => {
      const cur = get().normalize;
      const targetLufs = clamp(n.targetLufs ?? cur.targetLufs, NORMALIZE_LIMITS.minLufs, NORMALIZE_LIMITS.maxLufs);
      set({ normalize: { ...cur, ...n, targetLufs } });
      get().applyNormalize();
      persistSound();
    },
    applyNormalize: () => {
      const st = get();
      const { normalize, staging, native, track } = st;
      const r = computeTrackStaging(
        st,
        staging.sourceLufs,
        native && native.trackId === track?.id && (native.converted || native.upsampled)
          ? native.playbackPeakDbtp ??
              (native.upsampled && currentItemKey ? playbackPeaks[peakKey(currentItemKey, native.upsampleFactor)] ?? null : null)
          : track?.playbackPeakDbtp ?? staging.truePeakDbtp,
      );
      const engine = getEngine();
      engine.setNormalizeGainDb(r.gainDb);
      engine.setRawGainDb(r.rawGainDb);
      if (preloadedNext?.info && preloadedNext.fromTrackId === track?.id) {
        const qr = computeTrackStaging(
          st,
          preloadedNext.info.scan?.integratedLufs ?? null,
          preloadedNext.info.playbackPeakDbtp ?? preloadedNext.info.scan?.truePeakDbtp ?? null,
        );
        engine.setQueuedNormalizeGains?.(qr.gainDb, qr.rawGainDb);
      }
      set({
        normalize: { ...normalize, gainDb: r.gainDb },
        staging: {
          ...staging,
          rawGainDb: r.rawGainDb,
          expectedLufs: r.expectedOutputLufs,
          expectedPeakDbtp: r.expectedPeakDbtp,
          headroomLimited: r.headroomLimited,
          limitingDb: r.limitingDb,
        },
      });
    },
    setStaging: (patch) => {
      set({ staging: { ...get().staging, ...patch } });
      get().applyNormalize();
      persistSound();
    },
    startRouteWatcher: () => {
      void get().refreshDevices();
      return onDeviceChange(() => {
        log('Device change detected (devicechange).');
        void get().refreshDevices();
      });
    },
  };
});

void loadImpulseResponse().then((impulse) => {
  if (!impulse) return;
  const saved = useEngineStore.getState().convolution;
  useEngineStore.getState().setConvolution(impulse, saved.enabled, saved.wet, saved.name);
});

/** Wire engine events into the store once. */
/** When the knob was last moved in VELIQ (to tell our own hardware-volume echoes from volume keys). */
let lastLocalVolumeAt = 0;
let wired = false;
let restoredLastTrack = false;

/** Reopen (paused, at the start) the track that was loaded when the app last closed, so the queue comes back with it. */
export function restoreLastTrack(): void {
  if (restoredLastTrack) return;
  restoredLastTrack = true;
  const lib = useLibraryStore.getState();
  const item = lib.currentId ? getLibraryIndex(lib.items).byId.get(lib.currentId) : undefined;
  if (item && !useEngineStore.getState().track) void useEngineStore.getState().loadItem(item);
}

let loadSeq = 0;
let crossfadeInFlight = false;
let transitionTimer: ReturnType<typeof setInterval> | null = null;
/** Track id the crossfade was already started from, so it fires once per track. */
let crossfadedFrom: number | null = null;
let plannedNext: { fromTrackId: number; itemId: string } | null = null;
let preloadedNext: { fromTrackId: number; itemId: string; info: LoadedTrackInfo | null } | null = null;
let preloadInFlight: { key: string } | null = null;
const queuedLibraryIds = new WeakMap<LoadedTrackInfo, string>();

function clearTransitionPlan(clearEngine = true): void {
  plannedNext = null;
  preloadedNext = null;
  preloadInFlight = null;
  if (clearEngine) getEngine().clearQueued?.();
}

function pickNextItem(trackId: number, lib: ReturnType<typeof useLibraryStore.getState>): LibraryItem | null {
  const { byId } = getLibraryIndex(lib.items);
  if (plannedNext && plannedNext.fromTrackId === trackId) {
    const existing = byId.get(plannedNext.itemId);
    if (existing && lib.queue.includes(existing.id)) return existing;
    plannedNext = null;
  }
  const candidate = lib.next({ auto: true });
  if (!candidate) return null;
  plannedNext = { fromTrackId: trackId, itemId: candidate.id };
  return candidate;
}

/**
 * Track transitions: when crossfade is on, overlap the incoming track near track end.
 * When crossfade is off, pre-decode & queue the next same-rate track for sample-exact gapless playback.
 */
function startTransitionWatcher(): void {
  if (transitionTimer) return;
  transitionTimer = setInterval(() => {
    const st = useEngineStore.getState();
    const lib = useLibraryStore.getState();
    const track = st.track;
    if (!track || st.status !== 'playing' || st.loop.enabled) return;
    if (!lib.autoAdvance && lib.repeat !== 'one') {
      if (preloadedNext || preloadInFlight) clearTransitionPlan(true);
      return;
    }

    const remaining = track.durationSec - currentSeconds();
    if (lib.crossfadeSec > 0) {
      if (preloadedNext || preloadInFlight) clearTransitionPlan(true);
      if (crossfadeInFlight || crossfadedFrom === track.id || lib.repeat === 'one') return;
      const fade = Math.min(lib.crossfadeSec, track.durationSec / 3);
      if (fade < 0.5 || remaining > fade + loadLeadSec || remaining <= 0.3) return;
      const next = pickNextItem(track.id, lib);
      if (!next || next.id === lib.currentId) return;
      // Native output switches the device rate per track (bit-perfect); different rates can't overlap.
      if (getEngine().kind === 'tauri-native' && next.summary?.sampleRate !== track.metadata.sampleRate) return;
      crossfadedFrom = track.id;
      plannedNext = null;
      crossfadeInFlight = true;
      void st.loadItem(next, { crossfadeSec: fade }).finally(() => {
        crossfadeInFlight = false;
      });
      return;
    }

    const engine = getEngine();
    if (!engine.preloadNext) return;
    const leadSec = Math.max(5, loadLeadSec * 3);
    if (remaining > leadSec || remaining <= 0.05) return;
    if (preloadedNext && preloadedNext.fromTrackId === track.id) return;
    const next = pickNextItem(track.id, lib);
    if (!next) return;
    const key = `${track.id}:${next.id}`;
    if (preloadInFlight?.key === key) return;
    const request = { key };
    preloadInFlight = request;
    const startedAt = Date.now();
    void engine
      .preloadNext(next.file, next.cue ? { region: next.cue } : undefined)
      .then((info) => {
        if (preloadInFlight !== request) return;
        preloadInFlight = null;
        const cur = useEngineStore.getState();
        if (cur.track?.id !== track.id) {
          if (info) engine.clearQueued?.();
          return;
        }
        if (info) noteLoadTime(Date.now() - startedAt);
        preloadedNext = { fromTrackId: track.id, itemId: next.id, info };
        if (info) {
          queuedLibraryIds.set(info, next.id);
          const qr = computeTrackStaging(cur, info.scan?.integratedLufs ?? null, info.playbackPeakDbtp ?? info.scan?.truePeakDbtp ?? null);
          engine.setQueuedNormalizeGains?.(qr.gainDb, qr.rawGainDb);
        }
      })
      .catch(() => {
        if (preloadInFlight !== request) return;
        preloadInFlight = null;
        if (useEngineStore.getState().track?.id === track.id) {
          preloadedNext = { fromTrackId: track.id, itemId: next.id, info: null };
        }
      });
  }, 200);
}

export function wireEngineEvents(): void {
  if (wired) return;
  wired = true;

  if (isTauri()) {
    void listen<RemoteEqPayload>('veliq://remote-eq', (payload) => useEngineStore.getState().applyRemoteEq(payload));
  }

  // Native app: keep device/rate/exclusive facts, capabilities and the signal path current.
  onNativeOutput(() => {
    const info = nativeOutput();
    const prev = useEngineStore.getState().native;
    // The device list shows what the engine is really set to: "System default" or a fixed device.
    useEngineStore.setState({
      native: info,
      exclusive: info?.exclusiveRequested ?? false,
      // Keep the device list current with every route change (headphones in or out).
      ...(info ? { selectedSink: info.followDefault ? 'default' : info.deviceName, devices: nativeDevices(info), labelsAvailable: true } : {}),
    });
    // Re-run route matching (profile highlight, auto-exclusive) for the new device.
    if (info) void useEngineStore.getState().refreshDevices();
    // One volume: with a hardware volume control the knob follows the device (volume keys,
    // Control Center), ignoring the echo of VELIQ's own changes.
    if (info?.deviceName) deviceSwitch(info.deviceName);
    const st = useEngineStore.getState();
    if (prev?.deviceName !== info?.deviceName || prev?.streamRate !== info?.streamRate || prev?.upsampleFactor !== info?.upsampleFactor) {
      if (preloadedNext || preloadInFlight) {
        preloadedNext = null;
        preloadInFlight = null;
      }
    }
    // Remember an upsampled track's measured playback peak for its next play.
    if (info?.upsampled && info.playbackPeakDbtp !== null && st.track && info.trackId === st.track.id && currentItemKey) {
      rememberPlaybackPeak(currentItemKey, info.upsampleFactor, info.playbackPeakDbtp);
    }
    if (st.track && st.status !== 'loading' && (prev?.streamRate !== info?.streamRate || prev?.playbackPeakDbtp !== info?.playbackPeakDbtp)) {
      st.applyNormalize();
    }
    const hv = info?.hwVolume;
    if (hv && Date.now() - lastLocalVolumeAt > 600) {
      // The device runs at knob + loudness compensation; show the knob.
      const db = hv.muted ? A.volume.minDb : Math.min(A.volume.maxDb, Math.max(A.volume.minDb, hv.db - loudnessComp()));
      if (Math.abs(db - useEngineStore.getState().volumeDb) > 0.25) useEngineStore.setState({ volumeDb: db });
    }
    useEngineStore.getState().refreshCapabilities();
  });

  useLibraryStore.subscribe((cur, prev) => {
    if (
      cur.queue !== prev.queue ||
      cur.repeat !== prev.repeat ||
      cur.shuffle !== prev.shuffle ||
      cur.autoAdvance !== prev.autoAdvance ||
      cur.crossfadeSec !== prev.crossfadeSec
    ) {
      clearTransitionPlan(true);
    }
  });

  startTransitionWatcher();

  getEngine().on({
    gaplessAdvanced: ({ track }) => {
      const st = useEngineStore.getState();
      if (st.status === 'loading') return;
      const lib = useLibraryStore.getState();
      const targetItemId = queuedLibraryIds.get(track);
      clearTransitionPlan(false);
      crossfadedFrom = null;
      if (targetItemId) {
        const target = getLibraryIndex(lib.items).byId.get(targetItemId);
        if (target) lib.setCurrent(target.id);
      }
      const scan = track.scan;
      useEngineStore.setState({
        track,
        status: 'playing',
        error: null,
        analysis: null,
        loop: { a: null, b: null, enabled: false },
        signalPath: getEngine().signalPath(),
        staging: {
          ...st.staging,
          truePeakDbtp: scan?.truePeakDbtp ?? null,
          sourceLufs: scan ? scan.integratedLufs : null,
          samplePeakDbfs: scan ? scan.samplePeakDbfs : null,
          clippedSamples: scan?.clippedSamples ?? 0,
          clipEvents: scan?.clipEvents ?? 0,
        },
      });
      useEngineStore.getState().applyNormalize();
    },
    ended: () => {
      // The crossfade already loading the next track starts it (as a plain start, now that nothing sounds).
      if (crossfadeInFlight) return;
      const lib = useLibraryStore.getState();
      const st = useEngineStore.getState();
      let next: LibraryItem | null = null;
      if (lib.autoAdvance || lib.repeat === 'one') {
        if (plannedNext && plannedNext.fromTrackId === st.track?.id) {
          const candidate = getLibraryIndex(lib.items).byId.get(plannedNext.itemId);
          if (candidate && lib.queue.includes(candidate.id)) next = candidate;
        }
        if (!next) next = lib.next({ auto: true });
      }
      clearTransitionPlan(false);
      if (next) void st.playItem(next);
      else useEngineStore.setState({ status: 'paused' });
    },
    analysis: (analysis) => {
      const st = useEngineStore.getState();
      if (st.track?.id !== analysis.trackId) return;
      const waiting = normalizeIsWaiting(st);
      useEngineStore.setState({ analysis });
      const lib = useLibraryStore.getState();
      const cur = lib.currentId ? getLibraryIndex(lib.items).byId.get(lib.currentId) : undefined;
      if (cur) lib.setLoudness(cur.key, analysis.loudness.integratedLufs);
      // Keep the measurements for the library and leave active playback gain stable.
      if (cur) lib.setTruePeak(cur.key, analysis.loudness.truePeakDbtp);
      if (st.staging.truePeakDbtp === null) {
        useEngineStore.setState({
          staging: {
            ...st.staging,
            sourceLufs: analysis.loudness.integratedLufs,
            samplePeakDbfs: analysis.loudness.samplePeakDbfs,
            truePeakDbtp: analysis.loudness.truePeakDbtp,
          },
        });
        if (st.status !== 'playing' || waiting) useEngineStore.getState().applyNormalize();
      }
    },
    scan: ({ trackId, scan, durationSec, frames }) => {
      const st = useEngineStore.getState();
      if (st.track?.id !== trackId) return;
      const waiting = normalizeIsWaiting(st);
      // Progressive decode finished: the header's length estimate becomes the exact one.
      if (st.track && durationSec !== undefined && frames !== undefined) {
        useEngineStore.setState({ track: { ...st.track, durationSec, frames, scan } });
      }
      useEngineStore.setState({
        staging: {
          ...st.staging,
          truePeakDbtp: scan.truePeakDbtp,
          sourceLufs: scan.integratedLufs,
          samplePeakDbfs: scan.samplePeakDbfs,
          clippedSamples: scan.clippedSamples,
          clipEvents: scan.clipEvents,
        },
      });
      // Gain stays stable during playback, except when normalize was only waiting for this
      // measurement (turned on, or switched to Target, mid-song): then it is applied now.
      if (st.status !== 'playing' || waiting) useEngineStore.getState().applyNormalize();
    },
    error: (message) => useEngineStore.setState({ error: message }),
    latency: () => useEngineStore.setState({ signalPath: getEngine().signalPath() }),
  });
}
