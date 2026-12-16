// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import {
  THEMES, THEME_GROUPS, contrastRatio, knobFinishForTheme, deriveTheme, sanitizeTokens, applyTheme,
  MIN_ACCENT_CONTRAST, MIN_MUTED_CONTRAST, MIN_SECONDARY_CONTRAST, type ThemeId,
} from '../../src/config/theme';
import { effectiveKnobFinish, resolvePersistedTheme, useUiStore } from '../../src/state/ui.store';
import { APP_CONFIG } from '../../src/config/app.config';

const ids = Object.keys(THEMES) as ThemeId[];

describe('theme presets', () => {
  it.each(ids)('%s is readable on its panels without runtime correction', (id) => {
    const t = THEMES[id].tokens;
    expect(contrastRatio(t.accentPrimary, t.bgElevated)).toBeGreaterThanOrEqual(MIN_ACCENT_CONTRAST);
    expect(contrastRatio(t.accentSecondary, t.bgElevated)).toBeGreaterThanOrEqual(MIN_SECONDARY_CONTRAST);
    expect(contrastRatio(t.textMuted, t.bgElevated)).toBeGreaterThanOrEqual(MIN_MUTED_CONTRAST);
    expect(sanitizeTokens(t)).toEqual(t);
  });

  it.each(ids)('%s keeps near-neutral surfaces (accent carries identity)', (id) => {
    const { tokens: t, group } = THEMES[id];
    const maxChroma = group === 'vibrant' ? 22 : 14;
    for (const hex of [t.bgBase, t.bgElevated]) {
      const n = parseInt(hex.slice(1), 16);
      const c = [(n >> 16) & 255, (n >> 8) & 255, n & 255];
      expect(Math.max(...c) - Math.min(...c)).toBeLessThanOrEqual(maxChroma);
    }
  });

  it('derives a complete variable set with readable text on accent', () => {
    for (const id of ids) {
      const v = deriveTheme(THEMES[id].tokens);
      for (const k of ['--bg-sunken', '--bg-raised', '--bg-hover', '--line', '--line-strong', '--on-accent', '--accent-primary-soft']) expect(v[k]).toBeTruthy();
      expect(contrastRatio(v['--on-accent']!, v['--accent-primary']!)).toBeGreaterThanOrEqual(4.5);
    }
  });

  it('applyTheme writes derived variables to the root', () => {
    const root = document.createElement('div');
    applyTheme(THEMES.amber.tokens, root);
    expect(root.style.getPropertyValue('--accent-primary')).toBe(THEMES.amber.tokens.accentPrimary);
    expect(root.style.getPropertyValue('--bg-raised')).not.toBe('');
  });
});

describe('theme groups', () => {
  it('every preset belongs to a listed group and the vibrant group lists its themes in order', () => {
    const groups = new Set(THEME_GROUPS.map((g) => g.id));
    for (const id of ids) expect(groups.has(THEMES[id].group)).toBe(true);
    expect(ids.filter((id) => THEMES[id].group === 'vibrant')).toEqual(['neon', 'volt', 'sunset', 'ultraviolet', 'tropic', 'arcade', 'flamingo', 'aurora', 'inferno', 'plasma']);
  });
});

describe('theme persistence', () => {
  it('a saved preset id always resolves to the current preset colours (stale tokens are ignored)', () => {
    const r = resolvePersistedTheme('amber', { ...THEMES.obsidian.tokens, accentPrimary: '#123456' });
    expect(r).toEqual({ themeId: 'amber', theme: THEMES.amber.tokens });
  });
  it('custom tokens are kept but sanitised; garbage falls back to the default', () => {
    expect(resolvePersistedTheme('custom', { ...THEMES.rose.tokens }).themeId).toBe('custom');
    expect(resolvePersistedTheme('custom', { accentPrimary: 'nope' } as never).theme.accentPrimary).toMatch(/^#[0-9A-F]{6}$/);
    expect(resolvePersistedTheme('vaporwave', null).themeId).toBe('obsidian');
  });
  it('switching presets and picking accents keep id and colours consistent', () => {
    const s = useUiStore.getState();
    s.setTheme('emerald');
    expect(useUiStore.getState().theme).toEqual(THEMES.emerald.tokens);
    s.setAccent('accentPrimary', '#ff00aa');
    expect(useUiStore.getState().themeId).toBe('custom');
    expect(useUiStore.getState().theme.bgBase).toBe(THEMES.emerald.tokens.bgBase);
    s.resetTheme();
    expect(useUiStore.getState().themeId).toBe('obsidian');
  });
});

describe('knob finish follows the theme', () => {
  it('maps accent hues to fitting metals', () => {
    expect(knobFinishForTheme(THEMES.amber.tokens)).toBe('gold');
    expect(knobFinishForTheme(THEMES.copper.tokens)).toBe('copper');
    expect(knobFinishForTheme(THEMES.rose.tokens)).toBe('rose');
    expect(knobFinishForTheme(THEMES.midnight.tokens)).toBe('cobalt');
    expect(knobFinishForTheme(THEMES.ultraviolet.tokens)).toBe('titanium');
    expect(knobFinishForTheme(THEMES.emerald.tokens)).toBe('titanium');
    expect(knobFinishForTheme(THEMES.mono.tokens)).toBe('silver');
  });
  it('always resolves to a defined finish, for every preset and odd custom colours', () => {
    const all = [...ids.map((id) => THEMES[id].tokens.accentPrimary), '#808080', '#FF0000', '#00FF00', '#0000FF', '#FFFFFF'];
    for (const accentPrimary of all) expect(APP_CONFIG.knobFinishes[knobFinishForTheme({ accentPrimary })]).toBeDefined();
  });
  it('auto tracks theme changes; an explicit pick sticks', () => {
    const s = useUiStore.getState();
    s.setKnobFinish('auto');
    s.setTheme('amber');
    expect(effectiveKnobFinish(useUiStore.getState())).toBe('gold');
    s.setTheme('midnight');
    expect(effectiveKnobFinish(useUiStore.getState())).toBe('cobalt');
    s.setKnobFinish('copper');
    s.setTheme('amber');
    expect(effectiveKnobFinish(useUiStore.getState())).toBe('copper');
    s.setKnobFinish('auto');
    s.resetTheme();
  });
});
