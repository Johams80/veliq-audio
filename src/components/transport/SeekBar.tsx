import { useEffect, useRef } from 'react';
import { peekEngine } from '../../audio/engine/engineInstance';
import { telemetryHub } from '../../audio/telemetry/telemetryHub';

export function formatTime(sec: number, millis = true): string {
  if (!Number.isFinite(sec) || sec < 0) return millis ? '0:00.000' : '0:00';
  const m = Math.floor(sec / 60);
  const s = sec - m * 60;
  return millis ? `${m}:${s.toFixed(3).padStart(6, '0')}` : `${m}:${String(Math.floor(s)).padStart(2, '0')}`;
}

/**
 * Precision seek bar. The playhead and time readouts are updated imperatively
 * from engine telemetry every display frame — not through React state.
 */
export function SeekBar({ durationSec, onSeek, disabled, showRemaining = false }: { durationSec: number; onSeek(sec: number): void; disabled: boolean; showRemaining?: boolean }) {
  const input = useRef<HTMLInputElement>(null);
  const time = useRef<HTMLSpanElement>(null);
  const right = useRef<HTMLSpanElement>(null);
  const dragging = useRef(false);
  const dur = useRef(durationSec);
  dur.current = durationSec;

  useEffect(
    () =>
      telemetryHub.onFrame(() => {
        const t = peekEngine()?.telemetry();
        if (!t || !input.current || !time.current) return;
        const live = t.positionSamples() / t.sampleRate();
        if (!dragging.current) input.current.value = String(live);
        const sec = dragging.current ? Number(input.current.value) : live;
        const d = dur.current;
        time.current.textContent = formatTime(sec, !showRemaining);
        if (showRemaining && right.current && d > 0) right.current.textContent = `−${formatTime(Math.max(0, d - sec), false)}`;
        input.current.style.setProperty('--progress', d > 0 ? `${(sec / d) * 100}%` : '0%');
      }),
    [showRemaining],
  );

  return (
    <div className="seek">
      <span ref={time} className="seek__time mono" aria-hidden="true">
        {showRemaining ? '0:00' : '0:00.000'}
      </span>
      <input
        ref={input}
        className="seek__range"
        type="range"
        min={0}
        max={durationSec || 0}
        step={0.001}
        defaultValue={0}
        disabled={disabled}
        aria-label="Seek"
        onPointerDown={() => (dragging.current = true)}
        onPointerUp={() => (dragging.current = false)}
        onChange={(e) => onSeek(Number(e.target.value))}
      />
      <span ref={right} className="seek__time mono">
        {showRemaining ? `−${formatTime(durationSec, false)}` : formatTime(durationSec)}
      </span>
    </div>
  );
}
