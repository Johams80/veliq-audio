import { useEngineStore } from '../../state/engine.store';

const signed = (v: number, d = 1) => `${v > 0 ? '+' : v < 0 ? '−' : '±'}${Math.abs(v).toFixed(d)}`;
const num = (v: number | null) => (v === null || !Number.isFinite(v) ? '—' : `${v.toFixed(1)}`);

interface StageProps {
  label: string;
  value: string;
  unit?: string;
  note?: string;
  tone?: 'warn' | 'active';
}

/** One stage as a compact pill; the explanation lives in the tooltip and the accessible name. */
function Stage({ label, value, unit, note, tone }: StageProps) {
  const full = `${label}: ${value}${unit ? ` ${unit}` : ''}${note ? ` · ${note}` : ''}`;
  return (
    <span className={`gs__stage${tone ? ` gs__stage--${tone}` : ''}`} title={full} aria-label={full} role="listitem">
      <span className="gs__label">{label}</span>
      <span className="gs__value mono">
        {value}
        {unit && <span className="gs__unit">{unit}</span>}
      </span>
    </span>
  );
}

/** Source measurements and gain estimates for the Processed path. */
export function GainStagingStrip() {
  const track = useEngineStore((s) => s.track);
  const staging = useEngineStore((s) => s.staging);
  const normalize = useEngineStore((s) => s.normalize);
  const ab = useEngineStore((s) => s.ab);

  if (!track) return null;
  if (staging.sourceLufs === null) return <span className="muted small">Measuring this track…</span>;

  if (ab === 'raw') return <span className="muted small">Original · limiter bypassed</span>;

  const clipped = staging.clipEvents > 0;
  const peak = staging.truePeakDbtp ?? staging.samplePeakDbfs;
  const peakLabel = staging.truePeakDbtp !== null ? 'dBTP' : 'dBFS sample';

  return (
    <div className="gs" role="list" aria-label="Gain staging">
      <Stage
        label="Source"
        value={num(staging.sourceLufs)}
        unit="LUFS"
        note={`peak ${num(peak)} ${peakLabel}${clipped ? ` · ${staging.clipEvents} clip${staging.clipEvents === 1 ? '' : 's'} in the file` : ''}`}
        tone={clipped ? 'warn' : undefined}
      />
      <span className="gs__arrow" aria-hidden="true">›</span>
      <Stage
        label="Normalize"
        value={normalize.enabled ? signed(normalize.gainDb) : 'off'}
        unit={normalize.enabled ? 'dB' : undefined}
        note={
          !normalize.enabled
            ? 'mastered level kept'
            : normalize.mode === 'maxClean'
              ? 'max clean: gain follows measured true-peak headroom'
              : `${staging.headroomLimited ? `short of ${normalize.targetLufs} LUFS (headroom capped)` : `to ${normalize.targetLufs} LUFS`}${
                  staging.limitingDb > 0.05 ? ` · estimated reduction ${staging.limitingDb.toFixed(1)} dB` : ''
                }`
        }
        tone={normalize.enabled && staging.headroomLimited ? 'active' : undefined}
      />
      <span className="gs__arrow" aria-hidden="true">›</span>
      <Stage label="Estimated" value={num(staging.expectedLufs)} unit="LUFS" note={`peak ${num(staging.expectedPeakDbtp)} dBTP, estimated from configured gain and tone`} />
    </div>
  );
}

export function ClipChip() {
  const events = useEngineStore((s) => s.staging.clipEvents);
  if (events === 0) return null;
  return (
    <span className="chip chip--warn" title="Runs of samples at full scale in the source file: the master itself is clipped. VELIQ plays it as-is (no restoration).">
      Source clipped · {events}
    </span>
  );
}
