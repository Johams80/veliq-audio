import { detectPlatform, probeRuntime, type PlatformInfo } from '../platform/detect';
import { nativeOutput, type NativeOutputInfo } from '../platform/tauri';

/**
 * Truthful capability registry (AGENTS.md §2.1).
 *
 * Every DSP module and output-routing feature reports what it *actually* does
 * on the current runtime. Nothing is assumed from marketing intent:
 *  - REALTIME_WASM is reserved for a compiled WebAssembly kernel that is loaded
 *    and executing. No VELIQ WASM kernel ships yet, so nothing reports it.
 *  - REALTIME_JS: real-time DSP running as JavaScript inside an AudioWorklet.
 *  - REALTIME_NATIVE: real-time DSP in the native Rust engine, on the OS audio thread.
 */
export const CapabilityStatus = {
  REALTIME_WASM: 'REALTIME_WASM',
  REALTIME_JS: 'REALTIME_JS',
  REALTIME_NATIVE: 'REALTIME_NATIVE',
  OFFLINE_RENDER: 'OFFLINE_RENDER',
  NATIVE_EXCLUSIVE: 'NATIVE_EXCLUSIVE',
  BEST_EFFORT_BROWSER: 'BEST_EFFORT_BROWSER',
  BETA_DSP: 'BETA_DSP',
  UNSUPPORTED_ON_PLATFORM: 'UNSUPPORTED_ON_PLATFORM',
} as const;
export type CapabilityStatus = (typeof CapabilityStatus)[keyof typeof CapabilityStatus];

export type CapabilityGroup = 'engine' | 'dsp' | 'output' | 'visual' | 'screen' | 'library' | 'codec';

export interface Capability {
  id: string;
  group: CapabilityGroup;
  label: string;
  status: CapabilityStatus;
  /** Plain-language explanation shown in Diagnostics. */
  detail: string;
  /** What runtime check produced this status. */
  detectedBy: string;
}

/** Everything detection needs, injectable for tests. */
export interface CapabilityEnv {
  platform: PlatformInfo;
  hasAudioContext: boolean;
  hasAudioWorklet: boolean;
  hasWebAssembly: boolean;
  /** A VELIQ WASM kernel is compiled, instantiated and processing audio. */
  wasmKernelActive: boolean;
  hasWorker: boolean;
  hasSharedArrayBuffer: boolean;
  crossOriginIsolated: boolean;
  hasSetSinkId: boolean;
  hasDeviceChange: boolean;
  hasEnumerateDevices: boolean;
  hasSelectAudioOutput: boolean;
  hasOutputLatency: boolean;
  hasFullscreenApi: boolean;
  /** <input webkitdirectory> folder picking. */
  hasDirectoryInput: boolean;
  /** Drag-and-drop folder traversal (DataTransferItem.webkitGetAsEntry). */
  hasEntriesApi: boolean;
  /** HTMLMediaElement.canPlayType answers per MIME type. */
  canPlay: Record<string, '' | 'maybe' | 'probably'>;
  /** Native engine facts when running inside the VELIQ app (null in a browser). */
  native?: NativeOutputInfo | null;
}

export const CODEC_PROBES: { id: string; label: string; mime: string }[] = [
  { id: 'wav', label: 'WAV (PCM)', mime: 'audio/wav' },
  { id: 'flac', label: 'FLAC', mime: 'audio/flac' },
  { id: 'mp3', label: 'MP3', mime: 'audio/mpeg' },
  { id: 'ogg-vorbis', label: 'Ogg Vorbis', mime: 'audio/ogg; codecs="vorbis"' },
  { id: 'ogg-opus', label: 'Ogg Opus', mime: 'audio/ogg; codecs="opus"' },
  { id: 'aac', label: 'AAC / M4A', mime: 'audio/mp4; codecs="mp4a.40.2"' },
  { id: 'alac', label: 'ALAC', mime: 'audio/mp4; codecs="alac"' },
];

export function probeCapabilityEnv(wasmKernelActive = false): CapabilityEnv {
  const g = globalThis as typeof globalThis & { crossOriginIsolated?: boolean };
  const hasAC = typeof AudioContext !== 'undefined';
  const audioEl = typeof document !== 'undefined' ? document.createElement('audio') : null;
  const canPlay: CapabilityEnv['canPlay'] = {};
  for (const p of CODEC_PROBES) canPlay[p.id] = (audioEl?.canPlayType(p.mime) ?? '') as '' | 'maybe' | 'probably';
  const md = typeof navigator !== 'undefined' ? navigator.mediaDevices : undefined;
  return {
    platform: detectPlatform(probeRuntime()),
    hasAudioContext: hasAC,
    hasAudioWorklet: typeof AudioWorkletNode !== 'undefined',
    hasWebAssembly: typeof WebAssembly === 'object',
    wasmKernelActive,
    hasWorker: typeof Worker !== 'undefined',
    hasSharedArrayBuffer: typeof SharedArrayBuffer !== 'undefined',
    crossOriginIsolated: g.crossOriginIsolated === true,
    hasSetSinkId: hasAC && typeof (AudioContext.prototype as AudioContext & { setSinkId?: unknown }).setSinkId === 'function',
    hasDeviceChange: !!md && 'ondevicechange' in md,
    hasEnumerateDevices: !!md?.enumerateDevices,
    hasSelectAudioOutput: !!md && typeof (md as MediaDevices & { selectAudioOutput?: unknown }).selectAudioOutput === 'function',
    hasOutputLatency: hasAC && 'outputLatency' in AudioContext.prototype,
    hasFullscreenApi: typeof document !== 'undefined' && typeof document.documentElement?.requestFullscreen === 'function',
    hasDirectoryInput: typeof HTMLInputElement !== 'undefined' && 'webkitdirectory' in HTMLInputElement.prototype,
    hasEntriesApi: typeof DataTransferItem !== 'undefined' && 'webkitGetAsEntry' in DataTransferItem.prototype,
    canPlay,
    native: nativeOutput(),
  };
}

export function sharedTelemetryAvailable(env: CapabilityEnv): boolean {
  return env.hasSharedArrayBuffer && env.crossOriginIsolated;
}

const outputVisuals = [
  { id: 'visual.outputLoudness', label: 'Output loudness and sample peak', detail: 'K-weighted loudness and measured sample peaks in the selected playback path.' },
  { id: 'visual.stereo', label: 'Stereo and phase analysis', detail: 'Real output PCM drives the oscilloscope, vectorscope, phase correlation, balance, and mid/side energy ratio.' },
] as const;

export function detectCapabilities(env: CapabilityEnv): Capability[] {
  if (env.native) return detectNativeCapabilities(env, env.native);
  const { platform } = env;
  const web = platform.shell === 'web';
  const caps: Capability[] = [];
  const add = (c: Capability) => caps.push(c);
  const U = CapabilityStatus;

  // ---------------------------------------------------------------- engine
  add({
    id: 'engine.realtime',
    group: 'engine',
    label: 'Real-time engine thread',
    status: env.hasAudioWorklet ? U.REALTIME_JS : U.UNSUPPORTED_ON_PLATFORM,
    detail: env.hasAudioWorklet
      ? 'Playback, A/B and limiting run as JavaScript inside an AudioWorklet (audio render thread), never on the UI thread.'
      : 'AudioWorklet is unavailable; VELIQ cannot run real-time DSP here.',
    detectedBy: 'typeof AudioWorkletNode',
  });
  add({
    id: 'engine.wasm',
    group: 'engine',
    label: 'WebAssembly DSP kernel',
    status: env.wasmKernelActive ? U.REALTIME_WASM : env.hasAudioWorklet ? U.REALTIME_JS : U.UNSUPPORTED_ON_PLATFORM,
    detail: env.wasmKernelActive
      ? 'A compiled WASM kernel is loaded in the AudioWorklet.'
      : `No VELIQ WASM kernel is shipped yet — all DSP runs as JavaScript.${env.hasWebAssembly ? ' (This runtime can execute WebAssembly.)' : ' (This runtime has no WebAssembly.)'}`,
    detectedBy: 'kernel load state',
  });
  add({
    id: 'engine.telemetry',
    group: 'engine',
    label: 'Meter & spectrum telemetry transport',
    status: sharedTelemetryAvailable(env) ? U.REALTIME_JS : U.BEST_EFFORT_BROWSER,
    detail: sharedTelemetryAvailable(env)
      ? 'Lock-free SharedArrayBuffer rings: meters update every render quantum (128 frames).'
      : `SharedArrayBuffer unavailable (${env.crossOriginIsolated ? 'not supported' : 'page is not cross-origin isolated — COOP/COEP headers missing'}). Meters arrive over MessagePort in ~8-quantum batches.`,
    detectedBy: 'typeof SharedArrayBuffer && crossOriginIsolated',
  });
  add({
    id: 'engine.offline',
    group: 'engine',
    label: 'Offline analysis worker',
    status: env.hasWorker ? U.OFFLINE_RENDER : U.UNSUPPORTED_ON_PLATFORM,
    detail: env.hasWorker ? 'Loudness, true peak and waveform overview are computed in a Web Worker.' : 'Web Workers unavailable.',
    detectedBy: 'typeof Worker',
  });

  // ---------------------------------------------------------------- dsp
  add({
    id: 'dsp.eq',
    group: 'dsp',
    label: 'Parametric EQ',
    status: env.hasAudioWorklet ? U.REALTIME_JS : U.UNSUPPORTED_ON_PLATFORM,
    detail: 'Up to 10 RBJ biquad bands (bell, shelves, 12 dB/oct cuts) in 64-bit float, minimum phase (no latency). Changes crossfade over 20 ms; a flat EQ is skipped entirely (bit-exact).',
    detectedBy: 'AudioWorklet engine',
  });
  add({
    id: 'dsp.convolution',
    group: 'dsp',
    label: 'FIR convolution correction',
    status: env.hasAudioWorklet ? U.REALTIME_JS : U.UNSUPPORTED_ON_PLATFORM,
    detail: 'Mono/stereo WAV impulses up to 16,384 samples, independently convolved L/R with uniform 128-sample FFT partitions. Processed path only; the fixed 128-sample hop is included in A/B latency compensation.',
    detectedBy: 'AudioWorklet engine',
  });
  add({
    id: 'dsp.trackCrossfade',
    group: 'dsp',
    label: 'Gapless & track crossfade',
    status: env.hasAudioWorklet ? U.REALTIME_JS : U.UNSUPPORTED_ON_PLATFORM,
    detail: 'Same-rate tracks pre-queue on the audio thread for sample-exact gapless transitions when crossfade is off, or mix with equal-power gains (keeping each track’s normalize gain) when crossfade is on.',
    detectedBy: 'AudioWorklet engine',
  });
  add({
    id: 'dsp.limiter',
    group: 'dsp',
    label: 'True-peak output limiter',
    status: env.hasAudioWorklet ? U.REALTIME_JS : U.UNSUPPORTED_ON_PLATFORM,
    detail: 'End of the processed path: 4× oversampled (BS.1770-style) look-ahead true-peak limiter. Holds the ceiling for content within the detector passband (~20 kHz at 48 kHz); energy above that, which no 4× meter fully sees, can read slightly higher on an ideal reconstruction. Sample peaks never exceed the ceiling.',
    detectedBy: 'AudioWorklet engine',
  });
  add({
    id: 'dsp.normalize',
    group: 'dsp',
    label: 'Clean loudness normalization',
    status: env.hasWorker ? U.REALTIME_JS : U.UNSUPPORTED_ON_PLATFORM,
    detail: 'BS.1770 loudness and 4× oversampled true peak are measured per track in a worker; normalization applies gain within measured headroom.',
    detectedBy: 'analysis worker + AudioWorklet engine',
  });
  add({
    id: 'dsp.abBypass',
    group: 'dsp',
    label: 'Latency-compensated A/B bypass',
    status: env.hasAudioWorklet ? U.REALTIME_JS : U.UNSUPPORTED_ON_PLATFORM,
    detail: 'Raw path is delayed by the exact processed-path latency and switched with a linear crossfade.',
    detectedBy: 'AudioWorklet engine',
  });
  add({
    id: 'dsp.resampling',
    group: 'dsp',
    label: 'Native-rate playback',
    status: U.BEST_EFFORT_BROWSER,
    detail: web
      ? 'The AudioContext is created at the file’s sample rate when the browser accepts it, but the OS mixer may still resample to the device rate, and the device rate is not observable from a browser.'
      : 'Native rate switching arrives with the Tauri native adapter (Phase 5); until then the web engine is used.',
    detectedBy: 'AudioContext({ sampleRate })',
  });

  // ---------------------------------------------------------------- output
  const exclusiveDetail = web
    ? 'Impossible in any browser: Web Audio always plays through the OS shared mixer. Available only in the native app.'
    : platform.os === 'ios'
      ? 'iOS has no exclusive mode; AVAudioSession can prefer a rate but output is always system-mixed.'
      : platform.os === 'android'
        ? 'Android AAudio EXCLUSIVE is a low-latency MMAP request, not bit-perfect. Bit-perfect is USB-DAC only (Android 14+).'
        : 'Native exclusive output (WASAPI exclusive / CoreAudio hog mode / ALSA hw) arrives with the Tauri adapter in Phase 5.';
  add({
    id: 'output.exclusive',
    group: 'output',
    label: 'Exclusive / direct hardware output',
    status: U.UNSUPPORTED_ON_PLATFORM,
    detail: exclusiveDetail,
    detectedBy: `shell=${platform.shell}, os=${platform.os}`,
  });
  add({
    id: 'output.deviceSelection',
    group: 'output',
    label: 'Output device selection',
    status: env.hasSetSinkId ? U.BEST_EFFORT_BROWSER : U.UNSUPPORTED_ON_PLATFORM,
    detail: env.hasSetSinkId
      ? 'AudioContext.setSinkId routes to a chosen device (still through the OS mixer).'
      : 'AudioContext.setSinkId is not supported in this browser — output follows the system default device.',
    detectedBy: 'AudioContext.prototype.setSinkId',
  });
  add({
    id: 'output.deviceLabels',
    group: 'output',
    label: 'Device names',
    status: env.hasEnumerateDevices ? U.BEST_EFFORT_BROWSER : U.UNSUPPORTED_ON_PLATFORM,
    detail: env.hasSelectAudioOutput
      ? 'Device names appear after you pick an output in the browser’s selectAudioOutput prompt.'
      : 'Browsers hide device names until a media permission is granted; VELIQ asks only when you request named devices and never records audio.',
    detectedBy: 'navigator.mediaDevices.enumerateDevices',
  });
  add({
    id: 'output.routeDetection',
    group: 'output',
    label: 'Route auto-switching (HDMI / Headphone / Bluetooth)',
    status: env.hasDeviceChange ? U.BEST_EFFORT_BROWSER : U.UNSUPPORTED_ON_PLATFORM,
    detail: env.hasDeviceChange
      ? 'Device changes are detected via `devicechange`; the route type is a keyword heuristic on the device label because browsers never expose the transport (HDMI/Bluetooth/wired).'
      : 'No devicechange event in this runtime; route switching is manual.',
    detectedBy: "'ondevicechange' in navigator.mediaDevices",
  });
  add({
    id: 'output.bluetooth',
    group: 'output',
    label: 'Bluetooth fidelity',
    status: U.BEST_EFFORT_BROWSER,
    detail: 'Bluetooth always re-encodes through a lossy codec (SBC/AAC/aptX/LDAC); it can never be bit-perfect or exclusive on any platform.',
    detectedBy: 'platform fact',
  });
  add({
    id: 'output.latencyReport',
    group: 'output',
    label: 'Output latency reporting',
    status: env.hasOutputLatency ? U.BEST_EFFORT_BROWSER : U.UNSUPPORTED_ON_PLATFORM,
    detail: env.hasOutputLatency
      ? 'Shown latency = declared chain latency + browser-reported baseLatency/outputLatency.'
      : 'The browser does not report output latency; only VELIQ’s own chain latency is shown.',
    detectedBy: "'outputLatency' in AudioContext.prototype",
  });

  // ---------------------------------------------------------------- visual
  add({
    id: 'visual.spectrogram',
    group: 'visual',
    label: 'Spectrogram source',
    status: sharedTelemetryAvailable(env) ? U.REALTIME_JS : env.hasAudioContext ? U.BEST_EFFORT_BROWSER : U.UNSUPPORTED_ON_PLATFORM,
    detail: sharedTelemetryAvailable(env)
      ? 'Worklet STFT (Blackman-Harris, 75 % overlap) streamed through a shared ring — every hop is drawn.'
      : 'Fallback: AnalyserNode polled per frame (fixed Blackman window, may skip hops between frames).',
    detectedBy: 'telemetry transport',
  });

  for (const { id, label, detail } of outputVisuals) {
    add({
      id,
      group: 'visual',
      label,
      status: env.hasAudioWorklet ? U.REALTIME_JS : U.UNSUPPORTED_ON_PLATFORM,
      detail,
      detectedBy: 'AudioWorklet output telemetry',
    });
  }

  // ---------------------------------------------------------------- screen
  add({
    id: 'screen.defaultLock',
    group: 'screen',
    label: 'Locked default screen mode',
    // NATIVE_EXCLUSIVE is reserved for the native window lock once Phase 5 wires it.
    status: U.BEST_EFFORT_BROWSER,
    detail:
      platform.shell === 'web'
        ? 'A browser cannot lock its window size. VELIQ locks its stage instead: sized from your display and never reflowed; extra window space is letterboxed and a smaller window scales it uniformly.'
        : platform.shell === 'tauri-mobile'
          ? 'Mobile apps are always full-window; default mode is the safe-area stage.'
          : 'Native window size lock (setResizable(false)) is wired in Phase 5; the locked stage is used until then.',
    detectedBy: `shell=${platform.shell}`,
  });
  const iphoneSafari = web && platform.os === 'ios' && !env.hasFullscreenApi;
  add({
    id: 'screen.fullscreen',
    group: 'screen',
    label: 'Fullscreen mode',
    status: env.hasFullscreenApi ? U.BEST_EFFORT_BROWSER : U.UNSUPPORTED_ON_PLATFORM,
    detail: env.hasFullscreenApi
      ? 'Element Fullscreen API.'
      : iphoneSafari
        ? 'iPhone Safari does not allow element fullscreen. Add VELIQ to the Home Screen for a standalone full-screen app.'
        : 'Fullscreen API unavailable in this runtime.',
    detectedBy: 'Element.requestFullscreen',
  });

  // ---------------------------------------------------------------- library
  add({
    id: 'library.folders',
    group: 'library',
    label: 'Open and drop folders',
    status: env.hasDirectoryInput || env.hasEntriesApi ? U.BEST_EFFORT_BROWSER : U.UNSUPPORTED_ON_PLATFORM,
    detail:
      env.hasDirectoryInput || env.hasEntriesApi
        ? `Folders are read recursively when you pick${env.hasEntriesApi ? ' or drop' : ''} them. VELIQ saves copies of imported tracks. Re-import the folder to pick up new files.`
        : 'This browser cannot open folders; pick individual files instead.',
    detectedBy: "'webkitdirectory' in HTMLInputElement.prototype / DataTransferItem.webkitGetAsEntry",
  });

  // ---------------------------------------------------------------- codecs
  for (const p of CODEC_PROBES) {
    const answer = env.canPlay[p.id] ?? '';
    add({
      id: `codec.${p.id}`,
      group: 'codec',
      label: p.label,
      status: answer === '' ? U.UNSUPPORTED_ON_PLATFORM : U.BEST_EFFORT_BROWSER,
      detail:
        answer === ''
          ? 'The browser reports it cannot play this format.'
          : `Browser answers "${answer}" — confirmed only when a file actually decodes. Decoding is done by the browser’s codec.`,
      detectedBy: `canPlayType('${p.mime}')`,
    });
  }

  return caps;
}

export function capabilityById(caps: Capability[], id: string): Capability | undefined {
  return caps.find((c) => c.id === id);
}

/**
 * Inside the native app: what the Rust engine and the OS output actually do,
 * from the facts the engine reports (device, rates, exclusive state).
 * Codec and library entries are shared with the web registry.
 */
function detectNativeCapabilities(env: CapabilityEnv, n: NativeOutputInfo): Capability[] {
  const U = CapabilityStatus;
  const mac = n.platform === 'macos';
  const caps: Capability[] = [];
  const add = (c: Capability) => caps.push(c);
  const rate = (hz: number) => `${+(hz / 1000).toFixed(1)} kHz`;

  add({
    id: 'engine.realtime',
    group: 'engine',
    label: 'Real-time engine thread',
    status: U.REALTIME_NATIVE,
    detail: `Decoding, tone, EQ, normalize, A/B and the limiter run in the native Rust engine on the OS real-time audio thread (${mac ? 'CoreAudio' : n.platform}). The system does not throttle it when VELIQ is in the background.`,
    detectedBy: 'native engine (src-tauri)',
  });
  add({
    id: 'engine.telemetry',
    group: 'engine',
    label: 'Meter & spectrum telemetry transport',
    status: U.REALTIME_NATIVE,
    detail: 'The audio thread accumulates meters without ever blocking; the UI receives them as events about 30 times a second.',
    detectedBy: 'veliq://telemetry events',
  });
  add({
    id: 'engine.offline',
    group: 'engine',
    label: 'Offline analysis',
    status: U.OFFLINE_RENDER,
    detail: 'Loudness, true peak, LRA and the waveform overview are computed natively on a background thread.',
    detectedBy: 'native engine',
  });
  add({
    id: 'dsp.eq',
    group: 'dsp',
    label: 'Parametric EQ',
    status: U.REALTIME_NATIVE,
    detail: 'Up to 10 RBJ biquad bands (bell, shelves, 12 dB/oct cuts) in 64-bit float on the native audio thread, minimum phase (no latency). Changes crossfade over 20 ms; a flat EQ is skipped entirely (bit-exact).',
    detectedBy: 'native engine',
  });
  add({
    id: 'dsp.convolution',
    group: 'dsp',
    label: 'FIR convolution correction',
    status: U.REALTIME_NATIVE,
    detail: 'Mono/stereo WAV impulses up to 16,384 samples, independently convolved L/R with uniform 128-sample FFT partitions. Processed path only; the fixed 128-sample hop is included in A/B latency compensation.',
    detectedBy: 'native engine',
  });
  add({
    id: 'dsp.trackCrossfade',
    group: 'dsp',
    label: 'Gapless & track crossfade',
    status: U.REALTIME_NATIVE,
    detail: 'Consecutive tracks at the same engine rate pre-queue in the native audio thread for sample-exact gapless transitions (or equal-power overlap when crossfade is enabled). A sample-rate change reopens the output cleanly for bit-perfect switching.',
    detectedBy: 'native engine',
  });
  add({
    id: 'dsp.limiter',
    group: 'dsp',
    label: 'True-peak output limiter',
    status: U.REALTIME_NATIVE,
    detail: 'End of the processed path: 4× oversampled look-ahead true-peak limiter, at the native render rate, after VELIQ’s rate conversion.',
    detectedBy: 'native engine',
  });
  add({
    id: 'dsp.normalize',
    group: 'dsp',
    label: 'Clean loudness normalization',
    status: U.REALTIME_NATIVE,
    detail: 'BS.1770 loudness and true peak are measured natively; Both modes keep normalization gain within measured headroom.',
    detectedBy: 'native engine',
  });
  add({
    id: 'dsp.abBypass',
    group: 'dsp',
    label: 'Latency-compensated A/B bypass',
    status: U.REALTIME_NATIVE,
    detail: 'Raw path delayed by the exact limiter latency; linear crossfade.',
    detectedBy: 'native engine',
  });
  add({
    id: 'dsp.resampling',
    group: 'dsp',
    label: 'Native-rate playback',
    status: n.converted ? U.BEST_EFFORT_BROWSER : mac ? U.NATIVE_EXCLUSIVE : U.REALTIME_NATIVE,
    detail: n.upsampled
      ? `This ${rate(n.engineRate)} track is upsampled ${n.upsampleFactor}× in real time to ${rate(n.streamRate)}, the highest rate the device runs (linear-phase Kaiser-windowed sinc, 256 taps per phase: flat within ±0.00001 dB to 20 kHz, images and aliases below −160 dB); the hardware reports ${n.deviceRate ? rate(n.deviceRate) : 'that rate'}${n.deviceBits ? ` at ${n.deviceBits}-bit${n.deviceFloat ? ' float' : ''}` : ''}. Upsampling adds no detail beyond the file; it moves the reconstruction filtering into VELIQ, so the DAC’s own filter has less to do.`
      : n.converted
      ? `“${n.deviceName}” cannot run at ${rate(n.sourceRate)}, so this track was converted once to ${rate(n.streamRate)} with a band-limited (Kaiser-windowed sinc) resampler.`
      : mac
        ? `The device is switched to each track’s own rate; it reports ${n.deviceRate ? rate(n.deviceRate) : 'no rate'} for a ${n.streamRate ? rate(n.streamRate) : '—'} stream.`
        : `The stream runs at the track’s rate (${n.streamRate ? rate(n.streamRate) : '—'}); the OS may still convert for the device.`,
    detectedBy: mac ? 'kAudioDevicePropertyNominalSampleRate' : 'cpal stream config',
  });
  add({
    id: 'output.exclusive',
    group: 'output',
    label: 'Exclusive / direct hardware output',
    status: n.exclusiveHeld ? U.NATIVE_EXCLUSIVE : n.exclusiveSupported ? U.REALTIME_NATIVE : U.UNSUPPORTED_ON_PLATFORM,
    detail: n.exclusiveHeld
      ? `VELIQ holds “${n.deviceName}” exclusively (CoreAudio hog mode): no other app or system sound is mixed in, and nothing changes the device rate under it.`
      : n.exclusiveSupported
        ? 'Available: turn on Exclusive output in Settings → Output. Other apps and system sounds go silent on that device while VELIQ holds it.'
        : 'Exclusive output is implemented for macOS in this build; on this platform VELIQ plays through the shared mixer.',
    detectedBy: mac ? 'kAudioDevicePropertyHogMode' : `platform=${n.platform}`,
  });
  add({
    id: 'output.deviceSelection',
    group: 'output',
    label: 'Output device selection',
    status: U.REALTIME_NATIVE,
    detail: 'Any output device can be chosen directly; “System default” follows the OS setting.',
    detectedBy: 'native device list',
  });
  add({
    id: 'output.routeDetection',
    group: 'output',
    label: 'Route auto-switching (HDMI / Headphone / Bluetooth)',
    status: mac ? U.REALTIME_NATIVE : U.BEST_EFFORT_BROWSER,
    detail: mac
      ? 'Route changes come from CoreAudio notifications (devices added/removed, default output changed, headphones plugged into the built-in jack); the route type is the device’s real transport type, not a guess from its name.'
      : 'Device changes are detected when the stream reports an error; the route type is guessed from the device name.',
    detectedBy: mac ? 'CoreAudio property listeners + kAudioDevicePropertyTransportType' : 'cpal',
  });
  add({
    id: 'output.bluetooth',
    group: 'output',
    label: 'Bluetooth fidelity',
    status: U.BEST_EFFORT_BROWSER,
    detail: 'Bluetooth always re-encodes through a lossy codec (SBC/AAC/aptX/LDAC); it can never be bit-perfect or exclusive on any platform.',
    detectedBy: 'platform fact',
  });
  add({
    id: 'output.latencyReport',
    group: 'output',
    label: 'Output latency reporting',
    status: U.REALTIME_NATIVE,
    detail: n.bufferFrames > 0 && n.streamRate > 0 ? `Device buffer: ${n.bufferFrames} frames (${((1000 * n.bufferFrames) / n.streamRate).toFixed(1)} ms), plus VELIQ’s chain latency.` : 'The device did not report its buffer size. VELIQ reports its own chain latency.',
    detectedBy: 'native stream config',
  });
  add({
    id: 'visual.spectrogram',
    group: 'visual',
    label: 'Spectrogram source',
    status: U.REALTIME_NATIVE,
    detail: 'Native STFT (Blackman-Harris, 75 % overlap); the latest column is sent with each telemetry event.',
    detectedBy: 'native engine',
  });
  for (const { id, label, detail } of outputVisuals) {
    add({ id, group: 'visual', label, status: U.REALTIME_NATIVE, detail, detectedBy: 'native output telemetry' });
  }
  add({
    id: 'screen.defaultLock',
    group: 'screen',
    label: 'Locked default screen mode',
    status: U.NATIVE_EXCLUSIVE,
    detail: 'In default mode the app window is sized to the locked stage and made non-resizable; fullscreen mode lifts the lock.',
    detectedBy: 'Tauri window setResizable / setFullscreen',
  });
  add({
    id: 'screen.fullscreen',
    group: 'screen',
    label: 'Fullscreen mode',
    status: U.NATIVE_EXCLUSIVE,
    detail: 'Native window fullscreen.',
    detectedBy: 'Tauri window setFullscreen',
  });
  // Library and codecs: the web registry's library entry, and the codecs the native decoder ships.
  for (const c of detectCapabilities({ ...env, native: null })) {
    if (c.group === 'library') caps.push(c);
  }
  for (const p of [...CODEC_PROBES, { id: 'aiff', label: 'AIFF (PCM)' }]) {
    const supported = p.id !== 'ogg-opus';
    add({
      id: `codec.${p.id}`,
      group: 'codec',
      label: p.label,
      status: supported ? U.REALTIME_NATIVE : U.UNSUPPORTED_ON_PLATFORM,
      detail: supported ? 'Decoded natively (symphonia), with gapless trimming.' : 'The native decoder in this build has no Opus support.',
      detectedBy: 'symphonia codec registry',
    });
  }
  add({
    id: 'codec.dsd',
    group: 'codec',
    label: 'DSD (DSF, DFF)',
    status: U.REALTIME_NATIVE,
    detail:
      'DSD64–DSD512 converted to 176.4/192 kHz PCM while decoding: two linear-phase stages, flat within ±0.0001 dB to 30 kHz, at least 140 dB down from 50 kHz (DSD’s ultrasonic noise is removed). Not native DSD or DoP output; DST-compressed DFF is not supported.',
    detectedBy: 'veliq_core::dsd',
  });
  add({
    id: 'library.disk',
    group: 'library',
    label: 'Plays from disk',
    status: U.REALTIME_NATIVE,
    detail: 'The library keeps file paths: tracks are decoded straight from disk through a small streaming buffer, nothing is copied into VELIQ, and moved or deleted files are marked as missing.',
    detectedBy: 'native file access',
  });
  add({
    id: 'library.cue',
    group: 'library',
    label: 'CUE sheets',
    status: U.REALTIME_NATIVE,
    detail: 'Album images are split into their CUE tracks; each plays sample-exactly from its INDEX 01, and consecutive tracks join gaplessly.',
    detectedBy: 'CUE parser + region decoding',
  });
  return caps;
}
