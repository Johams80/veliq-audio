import type { CapabilityStatus } from '../../audio/capabilities';

const LABELS: Record<CapabilityStatus, string> = {
  REALTIME_WASM: 'Real-time · WASM',
  REALTIME_JS: 'Real-time · JS',
  REALTIME_NATIVE: 'Real-time · native',
  OFFLINE_RENDER: 'Offline render',
  NATIVE_EXCLUSIVE: 'Native exclusive',
  BEST_EFFORT_BROWSER: 'Best effort (browser)',
  BETA_DSP: 'Beta DSP',
  UNSUPPORTED_ON_PLATFORM: 'Unsupported here',
};

export function CapabilityBadge({ status, title }: { status: CapabilityStatus; title?: string }) {
  return (
    <span className={`cap-badge cap-badge--${status.toLowerCase()}`} title={title ?? status} data-status={status}>
      {LABELS[status]}
    </span>
  );
}
