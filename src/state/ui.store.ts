import { create } from 'zustand';
import { APP_CONFIG, type KnobFinish, type ScreenMode, type TabId } from '../config/app.config';
import { DEFAULT_THEME_ID, MIN_ACCENT_CONTRAST, MIN_SECONDARY_CONTRAST, THEMES, ensureContrast, isThemeId, knobFinishForTheme, sanitizeTokens, type ThemeId, type ThemeTokens } from '../config/theme';
import type { VuReferenceSetting } from '../audio/telemetry/vuReference';
import { loadPersisted, savePersisted } from './persist';

export type MeterMode = 'bar' | 'vu';
/** `auto` follows the active theme's colours (see knobFinishForTheme). */
export type KnobFinishSetting = KnobFinish | 'auto';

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
  /** What the user chose: a specific finish, or `auto` to follow the theme. */
  knobFinish: KnobFinishSetting;
  vuReference: VuReferenceSetting;
  setTab(tab: TabId): void;
  setSubTab(tab: TabId, sub: string): void;
  setScreenMode(mode: ScreenMode): void;
  setAccent(which: 'accentPrimary' | 'accentSecondary', hex: string): void;
  setTheme(id: ThemeId): void;
  resetTheme(): void;
  setMeterMode(mode: MeterMode): void;
  setKnobFinish(finish: KnobFinishSetting): void;
  setVuReference(v: VuReferenceSetting): void;
}

const subTabsOf = (tab: TabId): readonly { id: string; label: string }[] => APP_CONFIG.subTabs[tab];

const defaultSubTabs = Object.fromEntries(APP_CONFIG.tabs.map((t) => [t.id, subTabsOf(t.id)[0]?.id ?? ''])) as SubTabState;

export function isScreenMode(v: unknown): v is ScreenMode {
  return (APP_CONFIG.screenModes as readonly unknown[]).includes(v);
}

const isKnobFinish = (v: unknown): v is KnobFinish => typeof v === 'string' && Object.prototype.hasOwnProperty.call(APP_CONFIG.knobFinishes, v);
const isKnobFinishSetting = (v: unknown): v is KnobFinishSetting => v === 'auto' || isKnobFinish(v);

/** The finish knobs are actually drawn with. */
export function effectiveKnobFinish(s: Pick<UiState, 'knobFinish' | 'theme'>): KnobFinish {
  return s.knobFinish === 'auto' ? knobFinishForTheme(s.theme) : s.knobFinish;
}

const isVuReference = (v: unknown): v is VuReferenceSetting =>
  v === 'auto' || (typeof v === 'number' && (APP_CONFIG.meter.vuReferenceOptions as readonly number[]).includes(v));

const persisted = loadPersisted('ui', {
  themeId: DEFAULT_THEME_ID as ThemeId | 'custom',
  /** Only meaningful for `custom`: presets are always read from THEMES so preset updates reach saved users. */
  theme: null as ThemeTokens | null,
  meterMode: 'bar' as MeterMode,
  // Stored under a new key so everyone starts on Auto (the old key always held the old silver default).
  knobFinishSetting: 'auto' as KnobFinishSetting,
  vuReference: APP_CONFIG.meter.defaultVuReference as VuReferenceSetting,
});

/** Resolves what was saved into a consistent (id, tokens) pair. */
export function resolvePersistedTheme(themeId: unknown, saved: Partial<ThemeTokens> | null | undefined): { themeId: ThemeId | 'custom'; theme: ThemeTokens } {
  if (isThemeId(themeId)) return { themeId, theme: { ...THEMES[themeId].tokens } };
  if (themeId === 'custom' && saved) return { themeId: 'custom', theme: sanitizeTokens(saved) };
  return { themeId: DEFAULT_THEME_ID, theme: { ...THEMES[DEFAULT_THEME_ID].tokens } };
}
const initialTheme = resolvePersistedTheme(persisted.themeId, persisted.theme);

const save = (s: Pick<UiState, 'theme' | 'themeId' | 'meterMode' | 'knobFinish' | 'vuReference'>) =>
  savePersisted('ui', {
    themeId: s.themeId,
    theme: s.themeId === 'custom' ? s.theme : null,
    meterMode: s.meterMode,
    knobFinishSetting: s.knobFinish,
    vuReference: s.vuReference,
  });

export const useUiStore = create<UiState>()((set, get) => ({
  activeTab: 'listen',
  subTab: defaultSubTabs,
  // Screen mode always starts in `default`; fullscreen requires a user gesture.
  screenMode: 'default',
  theme: initialTheme.theme,
  themeId: initialTheme.themeId,
  themeNotice: null,
  meterMode: persisted.meterMode === 'vu' ? 'vu' : 'bar',
  knobFinish: isKnobFinishSetting(persisted.knobFinishSetting) ? persisted.knobFinishSetting : 'auto',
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
    const cur = get().theme;
    // Same worst-case surface the renderer checks against (the raised panel), so what is stored is what is shown.
    const res = ensureContrast(hex, cur.bgElevated, which === 'accentPrimary' ? MIN_ACCENT_CONTRAST : MIN_SECONDARY_CONTRAST);
    const theme = sanitizeTokens({ ...cur, [which]: res.color });
    set({
      theme,
      themeId: 'custom',
      themeNotice: res.adjusted ? `Lightened to ${res.color} to keep ${res.ratio.toFixed(1)}:1 contrast on panels.` : null,
    });
    save({ ...get(), theme, themeId: 'custom' });
  },
  setTheme: (themeId) => {
    if (!isThemeId(themeId)) return;
    const theme = { ...THEMES[themeId].tokens };
    set({ theme, themeId, themeNotice: null });
    save({ ...get(), theme, themeId });
  },
  resetTheme: () => get().setTheme(DEFAULT_THEME_ID),
  setMeterMode: (meterMode) => {
    set({ meterMode });
    save({ ...get(), meterMode });
  },
  setKnobFinish: (knobFinish) => {
    if (!isKnobFinishSetting(knobFinish)) return;
    set({ knobFinish });
    save({ ...get(), knobFinish });
  },
  setVuReference: (vuReference) => {
    if (!isVuReference(vuReference)) return;
    set({ vuReference });
    save({ ...get(), vuReference });
  },
}));
