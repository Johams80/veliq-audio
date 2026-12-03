import { APP_CONFIG, type RouteProfileId } from '../../config/app.config';
import type { OutputDevice } from './deviceManager';

export interface RouteDecision {
  profile: RouteProfileId | null;
  device: OutputDevice | null;
  limiterCeilingDbtp: number | null;
  /** Exclusive output was requested by the profile but cannot be honoured here. */
  exclusiveUnavailable: boolean;
  reason: string;
}

/**
 * Decides which route profile applies to the active output. The active output
 * is the selected device if it still exists, else the system default (browsers
 * follow the OS default automatically when the selected device disappears).
 */
export function decideRoute(devices: OutputDevice[], selectedId: string, exclusiveSupported: boolean): RouteDecision {
  const device = devices.find((d) => d.deviceId === selectedId) ?? devices.find((d) => d.isDefault) ?? devices[0] ?? null;
  if (!device) return { profile: null, device: null, limiterCeilingDbtp: null, exclusiveUnavailable: false, reason: 'No output devices reported.' };
  const profile = device.classification.profile;
  if (!profile) {
    return {
      profile: null,
      device,
      limiterCeilingDbtp: null,
      exclusiveUnavailable: false,
      reason: device.label ? `No profile matched "${device.label}".` : 'Device names hidden by the browser — grant access to enable route detection.',
    };
  }
  const p = APP_CONFIG.routeProfiles[profile];
  const exclusiveUnavailable = p.requestExclusive && !exclusiveSupported;
  return {
    profile,
    device,
    limiterCeilingDbtp: p.limiterCeilingDbtp,
    exclusiveUnavailable,
    reason: `${p.label} via ${device.classification.detectedBy === 'native-port-type' ? 'native port type' : `label heuristic ("${device.classification.matched ?? ''}")`}${
      exclusiveUnavailable ? ' — exclusive mode unavailable, playing through the shared OS mixer' : ''
    }.`,
  };
}
