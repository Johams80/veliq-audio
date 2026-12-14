import { useCallback, useId, useRef, type CSSProperties, type KeyboardEvent, type PointerEvent, type WheelEvent } from 'react';
import { APP_CONFIG, type KnobFinish } from '../../config/app.config';
import { effectiveKnobFinish, useUiStore } from '../../state/ui.store';
import { arcPath, dragValue, normToAngle, stepValue, valueToNorm, type Taper } from './knobMath';

export interface HardwareKnobProps {
  label: string;
  value: number;
  min: number;
  max: number;
  defaultValue: number;
  onChange(value: number): void;
  step?: number;
  taper?: Taper;
  unit?: string;
  format?(value: number): string;
  accent?: 'primary' | 'secondary';
  /** Metal finish; defaults to the user's choice in Appearance. */
  finish?: KnobFinish;
  size?: number;
  disabled?: boolean;
  /** Short description for assistive tech (what the control changes). */
  description?: string;
  /** Lit arc from the default value to the current one. Off where the position alone says it all (volume). */
  showArc?: boolean;
}

const DOUBLE_TAP_MS = 300;

/**
 * Continuous-parameter control (AGENTS.md §2.4).
 * Vertical drag with pointer capture, Shift = 10× fine, wheel steps,
 * double-click/double-tap reset, full role="slider" keyboard support.
 */
export function HardwareKnob(props: HardwareKnobProps) {
  const { label, value, min, max, defaultValue, onChange, step, taper = 'linear', unit = '', accent = 'primary', size = 72, disabled = false } = props;
  const userFinish = useUiStore(effectiveKnobFinish);
  const metal = APP_CONFIG.knobFinishes[props.finish ?? userFinish] ?? APP_CONFIG.knobFinishes.silver;
  const range = { min, max, step, taper };
  // Default readout precision follows the step (0.5 → 1 decimal); without a step, small ranges get 1 decimal.
  const decimals = step !== undefined ? (String(step).split('.')[1]?.length ?? 0) : Math.abs(max - min) <= 20 ? 1 : 0;
  const fmt = props.format ?? ((v: number) => `${v.toFixed(decimals)}${unit ? ` ${unit}` : ''}`);
  const drag = useRef<{ lastY: number; current: number; pointerId: number } | null>(null);
  const lastTap = useRef(0);
  const descId = useId();

  const emit = useCallback(
    (v: number) => {
      const c = Math.min(max, Math.max(min, v));
      if (c !== value) onChange(c);
    },
    [min, max, value, onChange],
  );

  const onPointerDown = (e: PointerEvent<HTMLDivElement>) => {
    if (disabled || e.button !== 0) return;
    e.preventDefault();
    if (e.pointerType === 'touch') {
      const now = performance.now();
      if (now - lastTap.current < DOUBLE_TAP_MS) {
        lastTap.current = 0;
        emit(defaultValue);
        return;
      }
      lastTap.current = now;
    }
    e.currentTarget.setPointerCapture?.(e.pointerId);
    e.currentTarget.focus();
    drag.current = { lastY: e.clientY, current: value, pointerId: e.pointerId };
  };

  const onPointerMove = (e: PointerEvent<HTMLDivElement>) => {
    const d = drag.current;
    if (!d || d.pointerId !== e.pointerId) return;
    // Incremental: each move applies its own delta, so pressing/releasing Shift mid-drag never jumps.
    const dy = d.lastY - e.clientY;
    d.lastY = e.clientY;
    d.current = dragValue(d.current, dy, e.shiftKey, range);
    emit(d.current);
  };

  const endDrag = (e: PointerEvent<HTMLDivElement>) => {
    if (drag.current?.pointerId === e.pointerId) {
      drag.current = null;
      e.currentTarget.releasePointerCapture?.(e.pointerId);
    }
  };

  const onWheel = (e: WheelEvent<HTMLDivElement>) => {
    if (disabled || e.deltaY === 0) return;
    emit(stepValue(value, e.deltaY < 0 ? 1 : -1, range, 1, e.shiftKey));
  };

  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (disabled) return;
    let next: number | null = null;
    switch (e.key) {
      case 'ArrowUp':
      case 'ArrowRight':
        next = stepValue(value, 1, range, 1, e.shiftKey);
        break;
      case 'ArrowDown':
      case 'ArrowLeft':
        next = stepValue(value, -1, range, 1, e.shiftKey);
        break;
      case 'PageUp':
        next = stepValue(value, 1, range, 10);
        break;
      case 'PageDown':
        next = stepValue(value, -1, range, 10);
        break;
      case 'Home':
        next = min;
        break;
      case 'End':
        next = max;
        break;
      case 'Delete':
      case 'Backspace':
      case 'Enter':
        next = defaultValue;
        break;
      default:
        return;
    }
    e.preventDefault();
    emit(next);
  };

  const n = valueToNorm(value, range);
  const angle = normToAngle(n);
  const detent = normToAngle(valueToNorm(defaultValue, range));
  const accentVar = accent === 'primary' ? 'var(--accent-primary)' : 'var(--accent-secondary)';
  const metalVars = { ...metalStyle(metal, accentVar, size), touchAction: 'none' } as CSSProperties;

  return (
    <div className={`hw-knob${disabled ? ' is-disabled' : ''}`} style={{ width: Math.max(size, 64) }}>
      <div
        className="hw-knob__control"
        role="slider"
        tabIndex={disabled ? -1 : 0}
        aria-label={label}
        aria-valuemin={min}
        aria-valuemax={max}
        aria-valuenow={Number(value.toFixed(3))}
        aria-valuetext={fmt(value)}
        aria-disabled={disabled || undefined}
        aria-describedby={props.description ? descId : undefined}
        style={metalVars}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={endDrag}
        onPointerCancel={endDrag}
        onLostPointerCapture={() => (drag.current = null)}
        onDoubleClick={() => !disabled && emit(defaultValue)}
        onWheel={onWheel}
        onKeyDown={onKeyDown}
      >
        <KnobVisual angle={angle} detent={detent} accentVar={accentVar} showArc={props.showArc} />
      </div>
      <div className="hw-knob__readout" aria-hidden="true">
        {fmt(value)}
      </div>
      <div className="hw-knob__label">{label}</div>
      {props.description && (
        <span id={descId} className="sr-only">
          {props.description}
        </span>
      )}
    </div>
  );
}

type Metal = (typeof APP_CONFIG.knobFinishes)[KnobFinish];

function metalStyle(metal: Metal, accentVar: string, size: number): CSSProperties {
  return {
    '--metal-hi': metal.highlight,
    '--metal-light': metal.light,
    '--metal-mid': metal.mid,
    '--metal-dark': metal.dark,
    '--metal-edge': metal.edge,
    '--knob-accent': accentVar,
    width: size,
    height: size,
  } as CSSProperties;
}

/** Purely visual knob: scale ring + machined body. Rotation is driven by `angle` (degrees). */
function KnobVisual({ angle, detent, accentVar, showArc = true }: { angle: number; detent: number; accentVar: string; showArc?: boolean }) {
  const c = 50;
  return (
    <>
      {/* Scale ring: graduations, track, luminous value arc, detent */}
      <svg className="hw-knob__scale" viewBox="0 0 100 100" aria-hidden="true">
        {Array.from({ length: 11 }, (_, i) => {
          const a = -135 + i * 27;
          const major = i % 5 === 0;
          if (Math.abs(a - detent) < 1) return null;
          return <line key={i} x1={c} y1={1.5} x2={c} y2={major ? 6 : 4.5} transform={`rotate(${a} ${c} ${c})`} className={`hw-knob__tick${major ? ' is-major' : ''}`} />;
        })}
        <path d={arcPath(c, c, 44.5, -135, 135)} className="hw-knob__track" />
        {showArc && Math.abs(angle - detent) > 0.5 && <path d={arcPath(c, c, 44.5, Math.min(detent, angle), Math.max(detent, angle))} className="hw-knob__arc" stroke={accentVar} />}
        {/* Centre-detent notch: a short bright tick at the default value */}
        <line x1={c} y1={-1.5} x2={c} y2={2.5} transform={`rotate(${detent} ${c} ${c})`} className="hw-knob__detent" />
      </svg>
      {/* Body: dark ribbed skirt (turns with the knob), spun-metal cap (light stays fixed), engraved pointer */}
      <div className="hw-knob__skirt" aria-hidden="true">
        <div className="hw-knob__ribs" style={{ transform: `rotate(${angle}deg)` }} />
      </div>
      <div className="hw-knob__cap" aria-hidden="true" />
      <div className="hw-knob__pointer" aria-hidden="true" style={{ transform: `rotate(${angle}deg)` }}>
        <span />
      </div>
    </>
  );
}

/** Non-interactive preview of a finish (used by the Appearance finish picker). */
export function KnobSwatch({ finish, size = 56, norm = 0.7 }: { finish: KnobFinish; size?: number; norm?: number }) {
  const angle = normToAngle(norm);
  return (
    <span className="hw-knob__control hw-knob__control--static" style={metalStyle(APP_CONFIG.knobFinishes[finish], 'var(--accent-primary)', size)} aria-hidden="true">
      <KnobVisual angle={angle} detent={normToAngle(0)} accentVar="var(--accent-primary)" />
    </span>
  );
}
