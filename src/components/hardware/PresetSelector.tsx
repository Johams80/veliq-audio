export interface PresetOption<T extends number | string> {
  value: T;
  label: string;
  hint?: string;
}

/**
 * Discrete setting picker (radiogroup with LED indicators). Used instead of a
 * knob where only a few sensible values exist (limiter ceiling, loudness target).
 */
export function PresetSelector<T extends number | string>({
  label,
  value,
  options,
  onChange,
  disabled = false,
}: {
  label: string;
  value: T;
  options: readonly PresetOption<T>[];
  onChange(v: T): void;
  disabled?: boolean;
}) {
  return (
    <div className={`segmented preset${disabled ? ' is-disabled' : ''}`} role="radiogroup" aria-label={label}>
      {options.map((o) => (
        <button
          key={String(o.value)}
          type="button"
          role="radio"
          aria-checked={value === o.value}
          className={value === o.value ? 'is-on' : undefined}
          onClick={() => onChange(o.value)}
          disabled={disabled}
          title={o.hint}
        >
          <span className="led" aria-hidden="true" />
          <span className="preset__label">{o.label}</span>
          {o.hint && <span className="preset__hint">{o.hint}</span>}
        </button>
      ))}
    </div>
  );
}
