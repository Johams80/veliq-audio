/**
 * Thin bridge to the Tauri v2 runtime, using the globals the native shell
 * injects (`app.withGlobalTauri`), so the web build needs no extra packages and
 * nothing here runs in a browser.
 */

export interface NativeDevice {
  name: string;
  /** builtin | usb | hdmi | displayport | bluetooth | airplay | thunderbolt | aggregate | virtual | other */
  transport: string;
  /** Built-in output currently routed to the headphone jack. */
  headphones: boolean;
  isDefault: boolean;
  nominalRate: number;
  rates: [number, number][];
  hogPid: number;
}

/** What the native output reports about itself (mirrors OutputInfo in src-tauri/src/output.rs). */
export interface NativeOutputInfo {
  platform: string;
  deviceName: string;
  followDefault: boolean;
  exclusiveSupported: boolean;
  exclusiveRequested: boolean;
  exclusiveHeld: boolean;
  streamRate: number;
  deviceRate: number;
  bufferFrames: number;
  bufferFixed: boolean;
  sourceRate: number;
  /** The device could not run at the file's rate, so the track was converted. */
  converted: boolean;
  /** Upsampling to the highest rate the device supports is on. */
  upsample: boolean;
  /** This track plays upsampled (an integer multiple of its own rate). */
  upsampled: boolean;
  /** Rate the engine runs at (meters, positions and latency are in these samples). */
  engineRate: number;
  /** Stream rate ÷ engine rate (1 = not upsampled). */
  upsampleFactor: number;
  /** Bits per sample the hardware runs at (0 = not reported), and whether that is float. */
  deviceBits: number;
  deviceFloat: boolean;
  error: string | null;
  devices: NativeDevice[];
  /** The device's own volume control (dB), when it has one; VELIQ's knob drives it. */
  hwVolume: NativeHwVolume | null;
}

export interface NativeHwVolume {
  db: number;
  minDb: number;
  maxDb: number;
  muted: boolean;
}

type Invoke = <T>(cmd: string, args?: unknown, options?: { headers?: Record<string, string> }) => Promise<T>;
type Unlisten = () => void;
type Listen = <T>(event: string, handler: (e: { payload: T }) => void) => Promise<Unlisten>;
interface TauriWindow {
  setFullscreen(on: boolean): Promise<void>;
  isFullscreen(): Promise<boolean>;
  setResizable(on: boolean): Promise<void>;
  setSize(size: unknown): Promise<void>;
}
interface TauriGlobals {
  core: { invoke: Invoke };
  event: { listen: Listen };
  window: { getCurrentWindow(): TauriWindow };
  dpi?: { LogicalSize: new (width: number, height: number) => unknown };
}

function globals(): TauriGlobals | null {
  if (typeof window === 'undefined') return null;
  return (window as unknown as { __TAURI__?: TauriGlobals }).__TAURI__ ?? null;
}

/** True inside the VELIQ native app (its global API is present). */
export function isTauri(): boolean {
  return globals() !== null;
}

export function invoke<T>(cmd: string, args?: unknown, options?: { headers?: Record<string, string> }): Promise<T> {
  const g = globals();
  if (!g) return Promise.reject(new Error('Not running in the VELIQ native app'));
  return g.core.invoke<T>(cmd, args, options);
}

export function listen<T>(event: string, handler: (payload: T) => void): Promise<Unlisten> {
  const g = globals();
  if (!g) return Promise.resolve(() => undefined);
  return g.event.listen<T>(event, (e) => handler(e.payload));
}

export function nativeWindow(): TauriWindow | null {
  return globals()?.window.getCurrentWindow() ?? null;
}

/** Default screen mode in the native app: window sized to the locked stage and not resizable. */
export async function lockNativeWindow(width: number, height: number): Promise<void> {
  const g = globals();
  const w = g?.window.getCurrentWindow();
  if (!g || !w) return;
  if (await w.isFullscreen()) await w.setFullscreen(false);
  await w.setResizable(true);
  if (g.dpi) await w.setSize(new g.dpi.LogicalSize(Math.round(width), Math.round(height)));
  await w.setResizable(false);
}

// ---- latest native output facts, for capabilities and Settings --------------

let latest: NativeOutputInfo | null = null;
const subscribers = new Set<() => void>();

export function nativeOutput(): NativeOutputInfo | null {
  return latest;
}

export function setNativeOutput(info: NativeOutputInfo): void {
  latest = info;
  subscribers.forEach((s) => s());
}

export function onNativeOutput(cb: () => void): () => void {
  subscribers.add(cb);
  return () => subscribers.delete(cb);
}
