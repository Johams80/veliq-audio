import { create } from 'zustand';
import { APP_CONFIG, type KnobFinish, type ScreenMode, type TabId } from '../config/app.config';
import { THEMES, ensureContrast, type ThemeId, type ThemeTokens } from '../config/theme';
import type { VuReferenceSetting } from '../audio/telemetry/vuReference';
import { loadPersisted, savePersisted } from './persist';

export type MeterMode = 'bar' | 'vu';

type SubTabState = { [K in TabId]: string };

export interface UiState {
  activeTab: TabId;
  subTab: SubTabState;
  screenMode: ScreenMode;
  theme: ThemeTokens;
  themeId: ThemeId | 'custom';
  /** Set when the contrast guard had to adjust a picked accent. */
  themeNotice: string | null;
  meterMode: MeterMode;
  knobFinish: KnobFinish;
  vuReference: VuReferenceSetting;
  setTab(tab: TabId): void;
  setSubTab(tab: TabId, sub: string): void;
  setScreenMode(mode: ScreenMode): void;
  setAccent(which: 'accentPrimary' | 'accentSecondary', hex: string): void;
  setTheme(id: ThemeId): void;
  resetTheme(): void;
  setMeterMode(mode: MeterMode): void;
  setKnobFinish(finish: KnobFinish): void;
  setVuReference(v: VuReferenceSetting): void;
}

const subTabsOf = (tab: TabId): readonly { id: string; label: string }[] => APP_CONFIG.subTabs[tab];

const defaultSubTabs = Object.fromEntries(APP_CONFIG.tabs.map((t) => [t.id, subTabsOf(t.id)[0]?.id ?? ''])) as SubTabState;

export function isScreenMode(v: unknown): v is ScreenMode {
  return (APP_CONFIG.screenModes as readonly unknown[]).includes(v);
}

const isKnobFinish = (v: unknown): v is KnobFinish => typeof v === 'string' && v in APP_CONFIG.knobFinishes;

const isVuReference = (v: unknown): v is VuReferenceSetting =>
  v === 'auto' || (typeof v === 'number' && (APP_CONFIG.meter.vuReferenceOptions as readonly number[]).includes(v));

const persisted = loadPersisted('ui', {
  themeId: 'obsidian' as ThemeId | 'custom',
  theme: { ...THEMES.obsidian.tokens } as ThemeTokens,
  meterMode: 'bar' as MeterMode,
  knobFinish: APP_CONFIG.defaultKnobFinish as KnobFinish,
  vuReference: APP_CONFIG.meter.defaultVuReference as VuReferenceSetting,
});

const save = (s: Pick<UiState, 'theme' | 'themeId' | 'meterMode' | 'knobFinish' | 'vuReference'>) =>
  savePersisted('ui', { theme: s.theme, themeId: s.themeId, meterMode: s.meterMode, knobFinish: s.knobFinish, vuReference: s.vuReference });

export const useUiStore = create<UiState>()((set, get) => ({
  activeTab: 'listen',
  subTab: defaultSubTabs,
  // Screen mode always starts in `default`; fullscreen requires a user gesture.
  screenMode: 'default',
  theme: persisted.theme,
  themeId: persisted.themeId in THEMES ? persisted.themeId : 'custom',
  themeNotice: null,
  meterMode: persisted.meterMode === 'vu' ? 'vu' : 'bar',
  knobFinish: isKnobFinish(persisted.knobFinish) ? persisted.knobFinish : (APP_CONFIG.defaultKnobFinish as KnobFinish),
  vuReference: isVuReference(persisted.vuReference) ? persisted.vuReference : 'auto',

  setTab: (tab) => {
    if (APP_CONFIG.tabs.some((t) => t.id === tab)) set({ activeTab: tab });
  },
  setSubTab: (tab, sub) => {
    if (!subTabsOf(tab).some((s) => s.id === sub)) return;
    set({ subTab: { ...get().subTab, [tab]: sub } });
  },
  setScreenMode: (mode) => {
    // Invariant: only `default`, `fullscreen` and `mini` exist. Anything else is rejected.
    if (!isScreenMode(mode)) throw new Error(`Invalid screen mode: ${String(mode)}`);
    set({ screenMode: mode });
  },
  setAccent: (which, hex) => {
    const minRatio = which === 'accentPrimary' ? undefined : 3;
    const res = ensureContrast(hex, get().theme.bgBase, minRatio);
    const theme = { ...get().theme, [which]: res.color };
    set({
      theme,
      themeId: 'custom',
      themeNotice: res.adjusted ? `Adjusted to ${res.color} to keep ${res.ratio.toFixed(1)}:1 contrast on the base surface.` : null,
    });
    save({ ...get(), theme, themeId: 'custom' });
  },
  setTheme: (themeId) => {
    const preset = THEMES[themeId];
    if (!preset) return;
    const theme = { ...preset.tokens };
    set({ theme, themeId, themeNotice: null });
    save({ ...get(), theme, themeId });
  },
  resetTheme: () => {
    const theme = { ...THEMES.obsidian.tokens };
    set({ theme, themeId: 'obsidian', themeNotice: null });
    save({ ...get(), theme, themeId: 'obsidian' });
  },
  setMeterMode: (meterMode) => {
    set({ meterMode });
    save({ ...get(), meterMode });
  },
  setKnobFinish: (knobFinish) => {
    if (!isKnobFinish(knobFinish)) return;
    set({ knobFinish });
    save({ ...get(), knobFinish });
  },
  setVuReference: (vuReference) => {
    if (!isVuReference(vuReference)) return;
    set({ vuReference });
    save({ ...get(), vuReference });
  },
}));
