import type { RouteProfileId } from '../../config/app.config';

export interface RouteClassification {
  profile: RouteProfileId | null;
  /** How the class was determined — surfaced verbatim in Diagnostics. */
  detectedBy: 'device-label-heuristic' | 'native-port-type' | 'none';
  matched?: string;
}

const RULES: { profile: RouteProfileId; patterns: RegExp[] }[] = [
  { profile: 'hdmi', patterns: [/\bhdmi\b/i, /displayport/i, /\bdp audio\b/i, /\btv\b/i, /\bavr\b/i, /receiver/i] },
  {
    profile: 'bluetooth',
    patterns: [/bluetooth/i, /airpods/i, /\bbeats\b/i, /\bwh-\d/i, /\bwf-\d/i, /galaxy buds/i, /\bbose\b.*(qc|quietcomfort|soundlink)/i, /hands-?free/i, /\ba2dp\b/i],
  },
  { profile: 'headphone', patterns: [/headphone/i, /headset/i, /earphone/i, /\bdac\b/i, /usb audio/i, /external headphones/i] },
];

/**
 * Browsers expose only a device *label* — never the transport type — so route
 * class on the web is a keyword heuristic and is always reported as such.
 */
export function classifyByLabel(label: string): RouteClassification {
  const clean = label.replace(/^(default|communications)\s*-\s*/i, '');
  for (const rule of RULES) {
    for (const re of rule.patterns) {
      const m = re.exec(clean);
      if (m) return { profile: rule.profile, detectedBy: 'device-label-heuristic', matched: m[0] };
    }
  }
  return { profile: null, detectedBy: clean ? 'device-label-heuristic' : 'none' };
}
