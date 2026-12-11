import { APP_CONFIG, type ScreenMode } from '../config/app.config';

export interface Size {
  width: number;
  height: number;
}

export interface StageLayout {
  mode: ScreenMode;
  /** Locked logical stage size in CSS px. Never derived from window size in `default`. */
  stage: Size;
  /** Uniform scale applied when the viewport is smaller than the stage (≤ 1). */
  scale: number;
  compact: boolean;
}

type ScreenCfg = typeof APP_CONFIG.screen;

/**
 * `default` stage: a fixed fraction of the *display* (not the window), at the
 * locked aspect ratio, clamped to the minimum design size. Compact displays
 * (phones) use the full display at its current orientation.
 */
export function computeDefaultStage(display: Size, cfg: ScreenCfg = APP_CONFIG.screen): { stage: Size; compact: boolean } {
  const compact = Math.min(display.width, display.height) < cfg.compactBreakpoint && display.width < cfg.minWidth;
  if (compact) return { stage: { width: Math.round(display.width), height: Math.round(display.height) }, compact: true };
  let width = display.width * cfg.defaultFraction;
  let height = width / cfg.aspect;
  const maxH = display.height * cfg.defaultFraction;
  if (height > maxH) {
    height = maxH;
    width = height * cfg.aspect;
  }
  width = Math.max(cfg.minWidth, width);
  height = Math.max(cfg.minHeight, height);
  return { stage: { width: Math.round(width), height: Math.round(height) }, compact: false };
}

/** Uniform down-scale so a locked stage fits the viewport without reflowing. */
export function fitScale(stage: Size, viewport: Size): number {
  return Math.min(1, viewport.width / stage.width, viewport.height / stage.height);
}

export function computeLayout(mode: ScreenMode, display: Size, viewport: Size, cfg: ScreenCfg = APP_CONFIG.screen): StageLayout {
  if (mode === 'mini') {
    const stage = { width: cfg.mini.width, height: cfg.mini.height };
    return { mode, stage, scale: fitScale(stage, viewport), compact: false };
  }
  if (mode === 'fullscreen') {
    return { mode, stage: { width: Math.round(viewport.width), height: Math.round(viewport.height) }, scale: 1, compact: viewport.width < cfg.compactBreakpoint };
  }
  const { stage, compact } = computeDefaultStage(display, cfg);
  return { mode, stage, scale: fitScale(stage, viewport), compact };
}

/** The fullscreen toggle: default ↔ fullscreen; leaving the mini player returns to default. */
export function nextScreenMode(current: ScreenMode): ScreenMode {
  return current === 'default' ? 'fullscreen' : 'default';
}
