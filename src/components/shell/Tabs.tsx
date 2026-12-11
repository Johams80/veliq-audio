import { useRef, type KeyboardEvent, type ReactNode } from 'react';

export interface TabDef {
  id: string;
  label: string;
}

export interface TabsProps {
  tabs: readonly TabDef[];
  active: string;
  onSelect(id: string): void;
  ariaLabel: string;
  level: 'top' | 'sub' | 'graph';
  idPrefix: string;
  /** Optional count shown after a label ("Tracks · 224"). */
  counts?: Partial<Record<string, number>>;
  /** Optional leading icon per tab. */
  icons?: Partial<Record<string, ReactNode>>;
}

/**
 * WAI-ARIA tablist with roving tabindex and arrow-key navigation.
 * Used for both top-level tabs and contextual sub-tabs — the only navigation
 * primitive in VELIQ (no sidebars, no drawers).
 */
export function Tabs({ tabs, active, onSelect, ariaLabel, level, idPrefix, counts, icons }: TabsProps) {
  const refs = useRef<(HTMLButtonElement | null)[]>([]);

  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    const i = tabs.findIndex((t) => t.id === active);
    let j = -1;
    if (e.key === 'ArrowRight') j = (i + 1) % tabs.length;
    else if (e.key === 'ArrowLeft') j = (i - 1 + tabs.length) % tabs.length;
    else if (e.key === 'Home') j = 0;
    else if (e.key === 'End') j = tabs.length - 1;
    if (j < 0) return;
    e.preventDefault();
    onSelect(tabs[j].id);
    refs.current[j]?.focus();
  };

  return (
    <div role="tablist" aria-label={ariaLabel} className={`tabs tabs--${level}`} onKeyDown={onKeyDown}>
      {tabs.map((t, i) => {
        const selected = t.id === active;
        return (
          <button
            key={t.id}
            ref={(el) => {
              refs.current[i] = el;
            }}
            role="tab"
            id={`${idPrefix}-tab-${t.id}`}
            aria-selected={selected}
            aria-controls={`${idPrefix}-panel-${t.id}`}
            tabIndex={selected ? 0 : -1}
            className={`tabs__tab${selected ? ' is-active' : ''}`}
            onClick={() => onSelect(t.id)}
          >
            <span className="led" aria-hidden="true" />
            {icons?.[t.id]}
            <span className="tabs__label">{t.label}</span>
            {counts?.[t.id] !== undefined && <span className="tabs__count"> · {counts[t.id]}</span>}
          </button>
        );
      })}
    </div>
  );
}
