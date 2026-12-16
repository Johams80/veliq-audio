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
  trackId: number;
  platform: string;
  deviceName: string;
  followDefault: boolean;
  exclusiveSupported: boolean;
  exclusiveRequested: boolean;
  exclusiveHeld: boolean;
  streamRate: number;
  streamChannels: number;
  streamBits: number;
  streamFloat: boolean;
  deviceRate: number;
  bufferFrames: number;
  bufferFixed: boolean;
  sourceRate: number;
  /** The device could not run at the file's rate, so the track was converted. */
  converted: boolean;
  playbackPeakDbtp: number | null;
  /** Upsampling to the highest rate the device supports is on. */
  upsample: boolean;
  /** This track plays upsampled (an integer multiple of its own rate). */
  upsampled: boolean;
  /** Rate the engine runs at (meters, positions and latency are in these samples). */
  engineRate: number;
  /** Stream rate ÷ the selected base rate (1 = not upsampled). */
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
  setMinSize(size: unknown): Promise<void>;
  setAlwaysOnTop(on: boolean): Promise<void>;
  setPosition(position: unknown): Promise<void>;
  outerPosition(): Promise<PhysicalPoint>;
  outerSize(): Promise<PhysicalExtent>;
}
interface PhysicalPoint {
  x: number;
  y: number;
}
interface PhysicalExtent {
  width: number;
  height: number;
}
interface TauriMonitor {
  position: PhysicalPoint;
  size: PhysicalExtent;
  /** Screen minus menu bar / dock / taskbar (newer Tauri versions). */
  workArea?: { position: PhysicalPoint; size: PhysicalExtent };
  scaleFactor: number;
}
interface TauriGlobals {
  core: { invoke: Invoke };
  event: { listen: Listen };
  window: { getCurrentWindow(): TauriWindow; currentMonitor?(): Promise<TauriMonitor | null> };
  dpi?: { LogicalSize: new (width: number, height: number) => unknown; PhysicalPosition?: new (x: number, y: number) => unknown };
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

/**
 * Default and mini screen modes in the native app: window sized to the locked stage and not resizable.
 * The mini player also drops the window's minimum size (so it can shrink) and floats above other windows.
 */
export function lockNativeWindow(width: number, height: number, opts: { mini?: boolean } = {}): Promise<void> {
  // One window change at a time: overlapping locks (default ↔ mini) would interleave their resizes.
  lockQueue = lockQueue.then(() => applyWindowLock(width, height, opts)).catch(() => undefined);
  return lockQueue;
}

let lockQueue: Promise<void> = Promise.resolve();

async function applyWindowLock(width: number, height: number, opts: { mini?: boolean }): Promise<void> {
  const g = globals();
  const w = g?.window.getCurrentWindow();
  if (!g || !w) return;
  const mini = opts.mini === true;
  if (await w.isFullscreen()) await w.setFullscreen(false);
  await w.setResizable(true);
  if (g.dpi) {
    const size = new g.dpi.LogicalSize(Math.round(width), Math.round(height));
    // The window's minimum must allow the mini size before resizing; restore no minimum otherwise (the size is locked anyway).
    await w.setMinSize(mini ? size : null);
    await w.setSize(size);
  }
  await w.setAlwaysOnTop(mini);
  await w.setResizable(false);
  // Entering the mini player: remember where the full window was, then park in the lower-right corner.
  // Leaving it: put the full window back where it was.
  if (mini && !inMini) {
    inMini = true;
    fullWindowPosition = await w.outerPosition().catch(() => null);
    await moveToLowerRight(g, w).catch(() => undefined);
  } else if (mini) {
    await moveToLowerRight(g, w).catch(() => undefined);
  } else if (inMini) {
    inMini = false;
    if (fullWindowPosition && g.dpi?.PhysicalPosition) await w.setPosition(new g.dpi.PhysicalPosition(fullWindowPosition.x, fullWindowPosition.y)).catch(() => undefined);
    fullWindowPosition = null;
  }
}

let inMini = false;
let fullWindowPosition: PhysicalPoint | null = null;
/** Gap between the mini player and the screen edges (logical px). */
const MINI_MARGIN = 16;

async function moveToLowerRight(g: TauriGlobals, w: TauriWindow): Promise<void> {
  const monitor = await g.window.currentMonitor?.();
  if (!monitor || !g.dpi?.PhysicalPosition) return;
  const area = monitor.workArea ?? { position: monitor.position, size: monitor.size };
  const outer = await w.outerSize();
  const margin = Math.round(MINI_MARGIN * monitor.scaleFactor);
  const x = area.position.x + area.size.width - outer.width - margin;
  const y = area.position.y + area.size.height - outer.height - margin;
  await w.setPosition(new g.dpi.PhysicalPosition(Math.max(area.position.x, x), Math.max(area.position.y, y)));
}

/** Fullscreen never floats on top: clear the mini player's always-on-top. */
export async function releaseAlwaysOnTop(): Promise<void> {
  await nativeWindow()?.setAlwaysOnTop(false);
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
