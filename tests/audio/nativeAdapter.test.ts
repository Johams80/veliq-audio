/// <reference types="node" />
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { NativeOutputInfo } from '../../src/platform/tauri';

/**
 * The native bridge, driven through a fake Tauri runtime: commands are
 * recorded, events are replayed. A contract check also reads the Rust sources
 * so the JSON shapes on both sides of the IPC cannot drift apart.
 */

type Call = { cmd: string; args: unknown; headers?: Record<string, string> };
const calls: Call[] = [];
const handlers = new Map<string, (e: { payload: unknown }) => void>();

const info = (over: Partial<NativeOutputInfo> = {}): NativeOutputInfo => ({
  trackId: 0,
  platform: 'macos',
  deviceName: 'MacBook Pro Speakers',
  followDefault: true,
  exclusiveSupported: true,
  exclusiveRequested: false,
  exclusiveHeld: false,
  streamRate: 44100,
  streamChannels: 2,
  streamBits: 32,
  streamFloat: true,
  deviceRate: 44100,
  bufferFrames: 1024,
  bufferFixed: true,
  sourceRate: 44100,
  converted: false,
  playbackPeakDbtp: null,
  upsample: false,
  upsampled: false,
  engineRate: 44100,
  upsampleFactor: 1,
  deviceBits: 24,
  deviceFloat: false,
  error: null,
  hwVolume: null,
  devices: [
    { name: 'MacBook Pro Speakers', transport: 'builtin', headphones: false, isDefault: true, nominalRate: 44100, rates: [[44100, 96000]], hogPid: -1 },
    { name: 'LG TV', transport: 'hdmi', headphones: false, isDefault: false, nominalRate: 48000, rates: [[48000, 48000]], hogPid: -1 },
  ],
  ...over,
});

let current = info();
let preloadQueued = true;
let loadGeneration = 0;
let commitLoad: ((generation: number) => Promise<void>) | undefined;
const fake = {
  core: {
    invoke: async (cmd: string, args?: unknown, options?: { headers?: Record<string, string> }) => {
      calls.push({ cmd, args, headers: options?.headers });
      if (cmd === 'set_output' || cmd === 'native_info') return current;
      if (cmd === 'begin_load') return ++loadGeneration;
      if (cmd === 'preload_track') {
        if (!preloadQueued) return { queued: false, track: null };
        return {
          queued: true,
          track: {
            trackId: Number(options?.headers?.['x-track-id']),
            sampleRate: 96000,
            channels: 2,
            frames: 96000 * 2,
            durationSec: 2,
            bitDepth: 24,
            codec: 'flac',
            scan: { truePeakDbtp: -1.5, integratedLufs: -15.0, samplePeakDbfs: -1.6, clippedSamples: 0, clipEvents: 0, durationSec: 2 },
            waveform: [[-0.5, 0.5], [-0.4, 0.4]],
            waveformBuckets: 1,
            output: { ...current, trackId: Number(options?.headers?.['x-track-id']), streamRate: 96000, deviceRate: 96000, sourceRate: 96000 },
          },
        };
      }
      if (cmd === 'load_track') {
        await commitLoad?.(Number(options?.headers?.['x-load-generation']));
        return {
          trackId: Number(options?.headers?.['x-track-id']),
          sampleRate: 96000,
          channels: 2,
          frames: 96000 * 3,
          durationSec: 3,
          bitDepth: 24,
          codec: 'flac',
          scan: { truePeakDbtp: -1, integratedLufs: -14.2, samplePeakDbfs: -1.1, clippedSamples: 0, clipEvents: 0, durationSec: 3 },
          waveform: [
            [-0.5, 0.5],
            [-0.4, 0.4],
          ],
          waveformBuckets: 1,
          output: { ...current, trackId: Number(options?.headers?.['x-track-id']), streamRate: 96000, deviceRate: 96000, sourceRate: 96000 },
        };
      }
      return null;
    },
  },
  event: {
    listen: async (event: string, h: (e: { payload: unknown }) => void) => {
      handlers.set(event, h);
      return () => handlers.delete(event);
    },
  },
  window: { getCurrentWindow: () => ({}) },
};
const emit = (event: string, payload: unknown) => handlers.get(event)?.({ payload });

// This file runs in its own node worker, so the fake runtime can stay installed.
(globalThis as unknown as { window?: unknown }).window = { __TAURI__: fake };

async function adapter() {
  const { TauriNativeAdapter } = await import('../../src/audio/engine/TauriNativeAdapter');
  const a = new TauriNativeAdapter();
  // let init() register listeners and apply the saved output
  await new Promise((r) => setTimeout(r, 0));
  return a;
}

const wavFile = () => {
  const b = new Uint8Array(64);
  return new File([b], 'Song.flac', { type: 'audio/flac' });
};

describe('TauriNativeAdapter (mock bridge)', () => {
  it('is chosen inside the native app', async () => {
    const { TauriNativeAdapter } = await import('../../src/audio/engine/TauriNativeAdapter');
    expect(TauriNativeAdapter.isAvailable()).toBe(true);
    const inst = await import('../../src/audio/engine/engineInstance');
    inst.setEngineForTests(null);
    expect(inst.getEngine().kind).toBe('tauri-native');
    inst.setEngineForTests(null);
  });

  it('opens the saved output on start, then loads tracks as raw bytes with headers', async () => {
    calls.length = 0;
    const a = await adapter();
    expect(calls[0].cmd).toBe('set_output');
    expect(calls[0].args).toEqual({ device: null, exclusive: false, bufferMs: 0, upsample: false });
    const t = await a.load(wavFile());
    const load = calls.find((c) => c.cmd === 'load_track')!;
    expect(load.args).toBeInstanceOf(Uint8Array);
    expect(load.headers?.['x-ext']).toBe('flac');
    expect(load.headers?.['x-buckets']).toBe('4096');
    expect(load.headers?.['x-load-generation']).toBe(String(loadGeneration));
    expect(t.decodedRate).toBe(96000);
    expect(t.contextRate).toBe(96000);
    expect(t.resampledOnDecode).toBe(false);
    expect(t.scan?.integratedLufs).toBe(-14.2);
    expect(t.metadata.sampleRate).toBe(96000);
  });

  it('passes a native buffer request in milliseconds for rate-specific sizing', async () => {
    const a = await adapter();
    calls.length = 0;
    a.setOutputBuffer(50);
    expect(a.outputBuffer).toBe(50);
    expect(calls.find((c) => c.cmd === 'set_output')?.args).toMatchObject({ bufferMs: 50 });
  });

  it('sends engine commands in the shapes the Rust side deserializes', async () => {
    const a = await adapter();
    await a.load(wavFile());
    calls.length = 0;
    await a.play();
    a.seek(1.5);
    a.setTone(3, -2, 0.25);
    a.setNormalizeGainDb(4.2);
    a.setLimiter(true, -0.3);
    a.setAb('raw');
    const cmds = calls.filter((c) => c.cmd === 'engine_cmd').map((c) => (c.args as { cmd: unknown }).cmd);
    expect(cmds).toEqual([
      { type: 'play' },
      { type: 'seek', sample: 144000 }, // 1.5 s at the file's 96 kHz
      { type: 'tone', bassDb: 3, trebleDb: -2, balance: 0.25 },
      { type: 'gain', db: 4.2 },
      { type: 'limiter', enabled: true, ceilingDbtp: -0.3 },
      { type: 'ab', mode: 'raw' },
    ]);
  });

  it('turns telemetry events into meter frames, spectrum columns, position and ended', async () => {
    const a = await adapter();
    let ended = 0;
    a.on({ ended: () => ended++ });
    emit('veliq://telemetry', {
      meter: [0.5, 0.4, 0.1, 0.08, 0.2, 0.18, 1, 1470],
      spectrum: [-200, -125, 0],
      position: 22050,
      playing: true,
      ended: 1,
      gaplessTrackId: null,
      latencySamples: 78,
      overruns: 0,
      worstCallbackRatio: 0.12,
    });
    const tel = a.telemetry();
    const frames: Float32Array[] = [];
    tel.drainMeters((f) => frames.push(f));
    expect(frames.length).toBe(1);
    expect(frames[0][0]).toBeCloseTo(0.5);
    expect(frames[0][7]).toBe(1470);
    const cols: Float32Array[] = [];
    tel.drainSpectrum((c) => cols.push(c));
    expect(Array.from(cols[0])).toEqual([-20, -12.5, 0]);
    expect(tel.positionSamples()).toBe(22050);
    expect(tel.isPlaying()).toBe(true);
    expect(ended).toBe(1);
  });

  it('reports exclusive output and the hardware rate in the signal path', async () => {
    current = info({ exclusiveRequested: true, exclusiveHeld: true, streamRate: 96000, deviceRate: 96000, engineRate: 96000 });
    const a = await adapter();
    await a.setExclusive(true);
    const p = a.signalPath();
    expect(p.osMixer).toBe('exclusive');
    expect(p.deviceRate).toBe(96000);
    expect(p.telemetry).toBe('native-ipc');
    expect(p.chain?.stages.at(-1)?.samples).toBe(12 + Math.round(0.0015 * 96000));
    current = info();
  });

  it('preloads compatible next tracks and promotes queued track + cached analysis on gaplessAdvanced', async () => {
    const a = await adapter();
    await a.load(wavFile());
    calls.length = 0;
    preloadQueued = true;
    const next = await a.preloadNext(wavFile());
    expect(next).not.toBeNull();
    expect(next?.scan?.integratedLufs).toBe(-15.0);
    expect(calls.some(({ args }) => (args as { cmd?: { type?: string } } | undefined)?.cmd?.type === 'queuedGain')).toBe(false);
    // Full analysis arrives before the gapless boundary; should be buffered until gaplessAdvanced.
    const gotAnalysis: number[] = [];
    const gotGapless: number[] = [];
    a.on({
      gaplessAdvanced: ({ track }) => gotGapless.push(track.id),
      analysis: (res) => gotAnalysis.push(res.trackId),
    });
    emit('veliq://analysis', {
      trackId: next!.id,
      integratedLufs: -14.8,
      loudnessRangeLu: 6.2,
      samplePeakDbfs: -1.6,
      truePeakDbtp: -1.5,
      rmsDbfs: -16,
      crestFactorDb: 14.4,
      durationSec: 2,
    });
    expect(gotAnalysis).toEqual([]);
    const tick = (gaplessTrackId: number) => emit('veliq://telemetry', {
      meter: [0, 0, 0, 0, 0, 0, 1, 128],
      spectrum: null,
      position: 128,
      playing: true,
      ended: 0,
      gaplessTrackId,
      latencySamples: null,
      overruns: 0,
      worstCallbackRatio: 0,
    });
    tick(next!.id);
    expect(gotGapless).toEqual([]);
    a.setQueuedNormalizeGains(-2.5, -1.5);
    tick(next!.id + 1);
    expect(gotGapless).toEqual([]);
    tick(next!.id);
    expect(gotGapless).toEqual([next!.id]);
    expect(gotAnalysis).toEqual([next!.id]);
    const cmds = calls.filter((c) => c.cmd === 'engine_cmd').map((c) => (c.args as { cmd: unknown }).cmd);
    expect(cmds).toContainEqual({ type: 'queuedGain', trackId: next!.id, gainDb: -2.5, rawGainDb: -1.5 });

    preloadQueued = false;
    expect(await a.preloadNext(wavFile())).toBeNull();
    preloadQueued = true;
    a.clearQueued();
    expect(calls.filter((c) => c.cmd === 'engine_cmd').map((c) => (c.args as { cmd: unknown }).cmd)).toContainEqual({ type: 'clearNext', generation: loadGeneration, throughTrackId: next!.id + 1 });
  });
});

describe('Hardware volume (one volume control)', () => {
  it('routes hardware volume and mute through the native output', async () => {
    current = info({ hwVolume: { db: -12, minDb: -63.5, maxDb: 0, muted: false } });
    const a = await adapter();
    calls.length = 0;
    a.setVolumeDb(-6);
    a.setVolumeDb(-Infinity);
    const hw = calls.filter((c) => c.cmd === 'set_hw_volume').map((c) => c.args);
    expect(hw).toEqual([{ db: -6 }, { db: null }]);
    expect(calls.some((c) => c.cmd === 'engine_cmd' && (c.args as { cmd: { type: string } }).cmd.type === 'volume')).toBe(false);
    current = info();
  });

  it('lets the native output apply the digital fallback on devices without hardware volume', async () => {
    current = info();
    const a = await adapter();
    calls.length = 0;
    a.setVolumeDb(-Infinity);
    expect(calls).toEqual([{ cmd: 'set_hw_volume', args: { db: null }, headers: undefined }]);
  });
});

describe('Native capabilities and routes', () => {
  it('capabilities come from the native engine’s own report', async () => {
    const { detectCapabilities, probeCapabilityEnv, capabilityById } = await import('../../src/audio/capabilities');
    const env = probeCapabilityEnv(false);
    const held = detectCapabilities({ ...env, native: info({ exclusiveHeld: true }) });
    expect(capabilityById(held, 'output.exclusive')?.status).toBe('NATIVE_EXCLUSIVE');
    expect(capabilityById(held, 'engine.realtime')?.status).toBe('REALTIME_NATIVE');
    expect(capabilityById(held, 'output.routeDetection')?.status).toBe('REALTIME_NATIVE');
    const shared = detectCapabilities({ ...env, native: info() });
    expect(capabilityById(shared, 'output.exclusive')?.status).toBe('REALTIME_NATIVE');
    const conv = detectCapabilities({ ...env, native: info({ converted: true, sourceRate: 88200, streamRate: 48000 }) });
    expect(capabilityById(conv, 'dsp.resampling')?.detail).toContain('converted');
    const win = detectCapabilities({ ...env, native: info({ platform: 'windows', exclusiveSupported: false }) });
    expect(capabilityById(win, 'output.exclusive')?.status).toBe('UNSUPPORTED_ON_PLATFORM');
  });

  it('route class comes from the real transport type', async () => {
    const { classifyNative, nativeDevices } = await import('../../src/audio/routing/deviceManager');
    const d = (transport: string, headphones = false) => ({ name: 'x', transport, headphones, isDefault: false, nominalRate: 48000, rates: [], hogPid: -1 }) as const;
    expect(classifyNative({ ...d('hdmi'), rates: [] }).profile).toBe('hdmi');
    expect(classifyNative({ ...d('displayport'), rates: [] }).profile).toBe('hdmi');
    expect(classifyNative({ ...d('bluetooth'), rates: [] }).profile).toBe('bluetooth');
    expect(classifyNative({ ...d('builtin', true), rates: [] }).profile).toBe('headphone');
    expect(classifyNative({ ...d('builtin'), rates: [] }).profile).toBeNull();
    expect(classifyNative({ ...d('usb'), rates: [] }).detectedBy).toBe('native-port-type');
    const list = nativeDevices(info());
    expect(list[0].deviceId).toBe('default');
    expect(list[0].label).toBe('Automatic (MacBook Pro Speakers)');
    expect(list.map((x) => x.deviceId)).toEqual(['default', 'MacBook Pro Speakers', 'LG TV']);
    expect(list[2].classification.profile).toBe('hdmi');
  });
});

describe('IPC contract with the Rust engine', () => {
  // vitest runs from the project root
  const root = process.env.VELIQ_ROOT ?? process.cwd();
  const src = (p: string) => readFileSync(resolve(root, p), 'utf8');
  const rust = src('src-tauri/src/output.rs');
  const ts = src('src/audio/engine/TauriNativeAdapter.ts');
  const camel = (s: string) => s.replace(/_([a-z])/g, (_, c: string) => c.toUpperCase());

  it('every engine command the UI sends exists on the Rust side', () => {
    const tsTypes = [...ts.matchAll(/\| \{ type: '([a-zA-Z]+)'/g)].map((m) => m[1]);
    const start = rust.indexOf('pub enum EngineCmd');
    const enumBody = rust.slice(start, rust.indexOf('\n}', start));
    const rustVariants = [...enumBody.matchAll(/^\s+([A-Z][A-Za-z]+)/gm)].map((m) => m[1].charAt(0).toLowerCase() + m[1].slice(1));
    expect(tsTypes.length).toBeGreaterThan(8);
    expect(new Set(tsTypes)).toEqual(new Set(rustVariants));
  });

  it('the output report has the same fields on both sides', () => {
    const start = rust.indexOf('pub struct OutputInfo');
    const body = rust.slice(start, rust.indexOf('}', start));
    const rustFields = [...body.matchAll(/pub ([a-z_]+):/g)].map((m) => camel(m[1]));
    const tsSrc = src('src/platform/tauri.ts');
    const tStart = tsSrc.indexOf('export interface NativeOutputInfo');
    const tBody = tsSrc.slice(tStart, tsSrc.indexOf('}', tStart));
    const tsFields = [...tBody.matchAll(/^\s+([a-zA-Z]+):/gm)].map((m) => m[1]);
    expect(new Set(tsFields)).toEqual(new Set(rustFields));
  });
});


it('supersedes a native load before the replacement finishes reading its file', async () => {
  const a = await adapter();
  let unblock!: () => void;
  let entered!: () => void;
  const firstInFlight = new Promise<void>(resolve => { entered = resolve; });
  let firstGeneration: number | undefined;
  let renderedGeneration: number | undefined;
  commitLoad = async generation => {
    if (firstGeneration === undefined) {
      firstGeneration = generation;
      await new Promise<void>(resolve => { unblock = resolve; entered(); });
    }
    if (generation !== loadGeneration) throw new Error('load superseded');
    renderedGeneration = generation;
  };
  try {
    const first = a.load(wavFile()).catch(error => error);
    await firstInFlight;
    await a.load(wavFile());
    unblock();
    expect((await first).message).toContain('superseded');
    expect(renderedGeneration).toBe(loadGeneration);
    expect(renderedGeneration).toBeGreaterThan(firstGeneration!);
  } finally {
    commitLoad = undefined;
  }
});
