import { describe, expect, it } from 'vitest';
import { APP_CONFIG } from '../../src/config/app.config';
import { computeDefaultStage, computeLayout, nextScreenMode } from '../../src/platform/screenMode';
import { isScreenMode, useUiStore } from '../../src/state/ui.store';
import { contrastRatio, ensureContrast, THEME_DEFAULTS } from '../../src/config/theme';

describe('screen modes', () => {
  it('only `default`, `fullscreen` and `mini` exist', () => {
    expect(APP_CONFIG.screenModes).toEqual(['default', 'fullscreen', 'mini']);
    expect(isScreenMode('default')).toBe(true);
    expect(isScreenMode('fullscreen')).toBe(true);
    expect(isScreenMode('mini')).toBe(true);
    for (const bad of ['windowed', 'maximized', 'compact', '', null, 3]) expect(isScreenMode(bad)).toBe(false);
  });

  it('the store rejects unknown modes; the fullscreen toggle goes default ↔ fullscreen', () => {
    const s = useUiStore.getState();
    expect(s.screenMode).toBe('default');
    expect(() => s.setScreenMode('maximized' as never)).toThrow();
    s.setScreenMode('fullscreen');
    expect(useUiStore.getState().screenMode).toBe('fullscreen');
    s.setScreenMode('mini');
    expect(useUiStore.getState().screenMode).toBe('mini');
    s.setScreenMode('default');
    expect(nextScreenMode('default')).toBe('fullscreen');
    expect(nextScreenMode('fullscreen')).toBe('default');
    expect(nextScreenMode('mini')).toBe('default');
  });

  it('the mini player is a fixed small stage, independent of the display', () => {
    const { width, height } = APP_CONFIG.screen.mini;
    const a = computeLayout('mini', { width: 2560, height: 1440 }, { width, height });
    const b = computeLayout('mini', { width: 1280, height: 800 }, { width: 1920, height: 1080 });
    expect(a.stage).toEqual({ width, height });
    expect(b.stage).toEqual({ width, height });
    expect(a.scale).toBe(1);
    expect(b.scale).toBe(1);
  });

  it('default stage is proportional to the display and locked to the design aspect', () => {
    const { stage, compact } = computeDefaultStage({ width: 2560, height: 1440 });
    expect(compact).toBe(false);
    const f = APP_CONFIG.screen.defaultFraction;
    // 16:9 display, 16:10 stage → height-limited.
    expect(stage.height).toBe(Math.round(1440 * f));
    expect(stage.width).toBe(Math.round(1440 * f * APP_CONFIG.screen.aspect));
    expect(stage.width / stage.height).toBeCloseTo(APP_CONFIG.screen.aspect, 2);
  });

  it('window resizes never change the default stage size — only its fit-scale', () => {
    const display = { width: 1920, height: 1080 };
    const a = computeLayout('default', display, { width: 1920, height: 1080 });
    const b = computeLayout('default', display, { width: 900, height: 600 });
    expect(b.stage).toEqual(a.stage);
    expect(a.scale).toBe(1);
    expect(b.scale).toBeLessThan(1);
    expect(b.stage.width * b.scale).toBeLessThanOrEqual(900);
  });

  it('fullscreen fills the viewport at scale 1', () => {
    const l = computeLayout('fullscreen', { width: 1920, height: 1080 }, { width: 1920, height: 1080 });
    expect(l.stage).toEqual({ width: 1920, height: 1080 });
    expect(l.scale).toBe(1);
  });

  it('phones use the full display in the current orientation', () => {
    expect(computeDefaultStage({ width: 390, height: 844 })).toEqual({ stage: { width: 390, height: 844 }, compact: true });
    expect(computeDefaultStage({ width: 844, height: 390 }).compact).toBe(true);
  });
});

describe('theme contrast safeguard', () => {
  it('defaults meet the contrast requirement on the obsidian base', () => {
    expect(contrastRatio(THEME_DEFAULTS.accentPrimary, THEME_DEFAULTS.bgBase)).toBeGreaterThan(4.5);
    expect(contrastRatio(THEME_DEFAULTS.accentSecondary, THEME_DEFAULTS.bgBase)).toBeGreaterThan(3);
  });

  it('an unreadable pick is lightened until it passes', () => {
    const r = ensureContrast('#101010', THEME_DEFAULTS.bgBase);
    expect(r.adjusted).toBe(true);
    expect(contrastRatio(r.color, THEME_DEFAULTS.bgBase)).toBeGreaterThanOrEqual(4.5);
  });

  it('store applies the guard and reset restores Cyan/Violet', () => {
    const s = useUiStore.getState();
    s.setAccent('accentPrimary', '#0b0c10');
    expect(contrastRatio(useUiStore.getState().theme.accentPrimary, THEME_DEFAULTS.bgBase)).toBeGreaterThanOrEqual(4.5);
    expect(useUiStore.getState().themeNotice).toMatch(/contrast/);
    s.resetTheme();
    expect(useUiStore.getState().theme.accentPrimary).toBe(THEME_DEFAULTS.accentPrimary);
    expect(useUiStore.getState().theme.accentSecondary).toBe(THEME_DEFAULTS.accentSecondary);
  });
});
