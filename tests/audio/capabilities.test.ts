import { describe, expect, it } from 'vitest';
import { CapabilityStatus, capabilityById, detectCapabilities, type CapabilityEnv } from '../../src/audio/capabilities';
import { detectPlatform } from '../../src/platform/detect';

const CHROME_MAC = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const SAFARI_IPHONE = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1';
const FIREFOX_WIN = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:133.0) Gecko/20100101 Firefox/133.0';

function env(over: Partial<CapabilityEnv> = {}, ua = CHROME_MAC, hasTauri = false): CapabilityEnv {
  return {
    platform: detectPlatform({ userAgent: ua, maxTouchPoints: ua === SAFARI_IPHONE ? 5 : 0, hasTauri, coarsePointer: ua === SAFARI_IPHONE }),
    hasAudioContext: true,
    hasAudioWorklet: true,
    hasWebAssembly: true,
    wasmKernelActive: false,
    hasWorker: true,
    hasSharedArrayBuffer: true,
    crossOriginIsolated: true,
    hasSetSinkId: true,
    hasDeviceChange: true,
    hasEnumerateDevices: true,
    hasSelectAudioOutput: false,
    hasOutputLatency: true,
    hasFullscreenApi: true,
    hasDirectoryInput: true,
    hasEntriesApi: true,
    canPlay: { wav: 'probably', flac: 'probably', mp3: 'probably', 'ogg-vorbis': 'probably', 'ogg-opus': 'probably', aac: 'probably', alac: '' },
    ...over,
  };
}

const status = (e: CapabilityEnv, id: string) => capabilityById(detectCapabilities(e), id)?.status;

describe('Truthful capability registry', () => {
  it('never reports REALTIME_WASM unless a WASM kernel is actually executing', () => {
    const caps = detectCapabilities(env({ hasWebAssembly: true, wasmKernelActive: false }));
    expect(caps.some((c) => c.status === CapabilityStatus.REALTIME_WASM)).toBe(false);
    expect(status(env(), 'engine.wasm')).toBe('REALTIME_JS');
    expect(status(env({ wasmKernelActive: true }), 'engine.wasm')).toBe('REALTIME_WASM');
  });

  it('exclusive output is UNSUPPORTED in every browser, and never NATIVE_EXCLUSIVE before the native bridge', () => {
    for (const ua of [CHROME_MAC, SAFARI_IPHONE, FIREFOX_WIN]) {
      expect(status(env({}, ua), 'output.exclusive')).toBe('UNSUPPORTED_ON_PLATFORM');
    }
    // Even inside a Tauri shell the native adapter is not wired yet (Phase 5).
    const caps = detectCapabilities(env({}, CHROME_MAC, true));
    expect(caps.some((c) => c.status === 'NATIVE_EXCLUSIVE')).toBe(false);
  });

  it('reports setSinkId absence honestly (Safari / Firefox)', () => {
    expect(status(env({ hasSetSinkId: false }, FIREFOX_WIN), 'output.deviceSelection')).toBe('UNSUPPORTED_ON_PLATFORM');
    expect(status(env({ hasSetSinkId: true }), 'output.deviceSelection')).toBe('BEST_EFFORT_BROWSER');
  });

  it('route detection is labelled a heuristic, never a native port type, on the web', () => {
    const c = capabilityById(detectCapabilities(env()), 'output.routeDetection');
    expect(c?.status).toBe('BEST_EFFORT_BROWSER');
    expect(c?.detail).toMatch(/heuristic/i);
  });

  it('falls back to MessagePort telemetry + AnalyserNode without cross-origin isolation', () => {
    const e = env({ crossOriginIsolated: false });
    expect(status(e, 'engine.telemetry')).toBe('BEST_EFFORT_BROWSER');
    expect(status(e, 'visual.spectrogram')).toBe('BEST_EFFORT_BROWSER');
    expect(capabilityById(detectCapabilities(e), 'engine.telemetry')?.detail).toMatch(/COOP\/COEP/);
    expect(status(env(), 'visual.spectrogram')).toBe('REALTIME_JS');
  });

  it('iPhone Safari: no element fullscreen is reported as unsupported with the PWA hint', () => {
    const c = capabilityById(detectCapabilities(env({ hasFullscreenApi: false }, SAFARI_IPHONE)), 'screen.fullscreen');
    expect(c?.status).toBe('UNSUPPORTED_ON_PLATFORM');
    expect(c?.detail).toMatch(/Home Screen/);
  });

  it('the web default-mode lock is best-effort (stage lock, not window lock)', () => {
    expect(status(env(), 'screen.defaultLock')).toBe('BEST_EFFORT_BROWSER');
  });

  it('codec support mirrors canPlayType and is never upgraded to a guarantee', () => {
    const e = env();
    expect(status(e, 'codec.alac')).toBe('UNSUPPORTED_ON_PLATFORM');
    expect(status(e, 'codec.flac')).toBe('BEST_EFFORT_BROWSER');
  });

  it('without AudioWorklet the real-time engine and limiter are unsupported', () => {
    const e = env({ hasAudioWorklet: false });
    expect(status(e, 'engine.realtime')).toBe('UNSUPPORTED_ON_PLATFORM');
    expect(status(e, 'dsp.limiter')).toBe('UNSUPPORTED_ON_PLATFORM');
  });

  it('folder import reports local track copies and manual re-import for new files', () => {
    const c = capabilityById(detectCapabilities(env()), 'library.folders');
    expect(c?.status).toBe('BEST_EFFORT_BROWSER');
    expect(c?.detail).toMatch(/saves copies of imported tracks/);
    expect(c?.detail).toMatch(/Re-import the folder/);
    expect(status(env({ hasDirectoryInput: false, hasEntriesApi: false }), 'library.folders')).toBe('UNSUPPORTED_ON_PLATFORM');
  });

  it('uses only the declared status vocabulary', () => {
    const allowed = new Set(Object.values(CapabilityStatus));
    for (const c of detectCapabilities(env())) expect(allowed.has(c.status)).toBe(true);
  });
});

describe('platform detection', () => {
  it('identifies OS / engine / shell', () => {
    expect(detectPlatform({ userAgent: CHROME_MAC, maxTouchPoints: 0, hasTauri: false, coarsePointer: false })).toMatchObject({ os: 'macos', engine: 'chromium', shell: 'web' });
    expect(detectPlatform({ userAgent: SAFARI_IPHONE, maxTouchPoints: 5, hasTauri: false, coarsePointer: true })).toMatchObject({ os: 'ios', engine: 'webkit' });
    expect(detectPlatform({ userAgent: FIREFOX_WIN, maxTouchPoints: 0, hasTauri: true, coarsePointer: false })).toMatchObject({ os: 'windows', engine: 'gecko', shell: 'tauri-desktop' });
  });
});
