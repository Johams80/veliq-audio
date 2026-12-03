export function OnOff({ value, onChange, label, disabled }: { value: boolean; onChange(v: boolean): void; label: string; disabled?: boolean }) {
  return (
    <div className="segmented segmented--small" role="radiogroup" aria-label={label}>
      {[false, true].map((v) => (
        <button
          key={String(v)}
          type="button"
          role="radio"
          aria-checked={value === v}
          className={value === v ? 'is-on' : undefined}
          onClick={() => onChange(v)}
          disabled={disabled}
        >
          <span className="led" aria-hidden="true" />
          {v ? 'On' : 'Off'}
        </button>
      ))}
    </div>
  );
}
