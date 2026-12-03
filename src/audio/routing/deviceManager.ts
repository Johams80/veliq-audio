import { classifyByLabel, type RouteClassification } from './classify';
import { invoke, isTauri, listen, nativeOutput, setNativeOutput, type NativeDevice, type NativeOutputInfo } from '../../platform/tauri';

export interface OutputDevice {
  deviceId: string;
  label: string;
  isDefault: boolean;
  classification: RouteClassification;
}

type SinkContext = AudioContext & { setSinkId?: (id: string) => Promise<void>; sinkId?: string };

export function supportsSetSinkId(): boolean {
  return typeof AudioContext !== 'undefined' && typeof (AudioContext.prototype as SinkContext).setSinkId === 'function';
}

/** Native app: the route class comes from the device's real transport type. */
export function classifyNative(d: NativeDevice): RouteClassification {
  if (d.transport === 'hdmi' || d.transport === 'displayport') return { profile: 'hdmi', detectedBy: 'native-port-type', matched: d.transport };
  if (d.transport === 'bluetooth') return { profile: 'bluetooth', detectedBy: 'native-port-type', matched: 'bluetooth' };
  if (d.headphones) return { profile: 'headphone', detectedBy: 'native-port-type', matched: 'headphone jack' };
  if (d.transport === 'usb') return { profile: 'headphone', detectedBy: 'native-port-type', matched: 'USB audio' };
  return { profile: null, detectedBy: 'native-port-type', matched: d.transport };
}

export function nativeDevices(info: NativeOutputInfo): OutputDevice[] {
  // "Automatic" is VELIQ's own pick, not macOS's default: plugged-in headphones over the speakers,
  // never a virtual device. (macOS also moves its default off a device VELIQ holds exclusively.)
  // While following it, name the device actually playing.
  const playing = info.followDefault ? info.devices.find((d) => d.name === info.deviceName) : undefined;
  const auto = playing ?? info.devices.find((d) => d.isDefault);
  return [
    {
      deviceId: 'default',
      label: auto ? `Automatic (${auto.name})` : 'Automatic',
      isDefault: true,
      classification: auto ? classifyNative(auto) : { profile: null, detectedBy: 'none' },
    },
    ...info.devices.map((d) => ({ deviceId: d.name, label: d.name, isDefault: false, classification: classifyNative(d) })),
  ];
}

/** Lists audio outputs. Labels are empty until the user grants a media permission. */
export async function listOutputs(): Promise<{ devices: OutputDevice[]; labelsAvailable: boolean }> {
  if (isTauri()) {
    const cached = nativeOutput();
    const info = cached ?? (await invoke<NativeOutputInfo>('native_info'));
    // Publishing a cached report again would re-trigger listeners that refresh this list.
    if (!cached) setNativeOutput(info);
    return { devices: nativeDevices(info), labelsAvailable: true };
  }
  if (!navigator.mediaDevices?.enumerateDevices) return { devices: [], labelsAvailable: false };
  const all = await navigator.mediaDevices.enumerateDevices();
  const outs = all.filter((d) => d.kind === 'audiooutput');
  const labelsAvailable = outs.some((d) => d.label !== '');
  return {
    labelsAvailable,
    devices: outs.map((d, i) => ({
      deviceId: d.deviceId,
      label: d.label || (d.deviceId === 'default' ? 'System default output' : `Output ${i + 1}`),
      isDefault: d.deviceId === 'default' || (i === 0 && !outs.some((o) => o.deviceId === 'default')),
      classification: classifyByLabel(d.label),
    })),
  };
}

/**
 * Chromium only reveals output labels after a getUserMedia grant. We ask only
 * when the user explicitly requests named devices, and immediately stop the
 * track — the microphone is never recorded.
 */
export async function requestDeviceLabels(): Promise<boolean> {
  const md = navigator.mediaDevices as MediaDevices & { selectAudioOutput?: () => Promise<MediaDeviceInfo> };
  try {
    if (typeof md.selectAudioOutput === 'function') {
      await md.selectAudioOutput();
      return true;
    }
    const stream = await md.getUserMedia({ audio: true });
    stream.getTracks().forEach((t) => t.stop());
    return true;
  } catch {
    return false;
  }
}

export async function applySink(ctx: AudioContext, deviceId: string): Promise<void> {
  const c = ctx as SinkContext;
  if (typeof c.setSinkId !== 'function') throw new Error('AudioContext.setSinkId is not supported in this browser');
  await c.setSinkId(deviceId === 'default' ? '' : deviceId);
}

export function onDeviceChange(cb: () => void): () => void {
  if (isTauri()) {
    // CoreAudio route notifications, forwarded by the native shell.
    let off: (() => void) | null = null;
    let cancelled = false;
    void listen<NativeOutputInfo>('veliq://route', (info) => {
      setNativeOutput(info);
      cb();
    }).then((u) => {
      if (cancelled) u();
      else off = u;
    });
    return () => {
      cancelled = true;
      off?.();
    };
  }
  const md = navigator.mediaDevices;
  if (!md || typeof md.addEventListener !== 'function') return () => undefined;
  md.addEventListener('devicechange', cb);
  return () => md.removeEventListener('devicechange', cb);
}
