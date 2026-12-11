import { useEffect, useState } from 'react';
import { useUiStore } from '../state/ui.store';
import { computeLayout, type Size, type StageLayout } from './screenMode';
import type { ScreenMode } from '../config/app.config';
import { lockNativeWindow, nativeWindow, releaseAlwaysOnTop } from './tauri';

function displaySize(): Size {
  const s = typeof screen !== 'undefined' ? screen : undefined;
  return { width: s?.availWidth || window.innerWidth, height: s?.availHeight || window.innerHeight };
}

function viewportSize(): Size {
  return { width: window.innerWidth, height: window.innerHeight };
}

export async function enterFullscreen(): Promise<boolean> {
  const w = nativeWindow();
  if (w) {
    // Native app: real window fullscreen; the size lock (and the mini player's float) is lifted.
    await releaseAlwaysOnTop();
    await w.setMinSize(null);
    await w.setResizable(true);
    await w.setFullscreen(true);
    return true;
  }
  const el = document.documentElement;
  if (typeof el.requestFullscreen !== 'function') return false;
  try {
    await el.requestFullscreen({ navigationUI: 'hide' });
    return true;
  } catch {
    return false;
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Native exit returns before macOS finishes its fullscreen animation, and window resizes during
 * that animation are ignored. Wait until the window is really windowed and has stopped resizing.
 */
async function settleAfterNativeFullscreen(): Promise<void> {
  const w = nativeWindow();
  if (!w) return;
  for (let t = 0; t < 2000 && (await w.isFullscreen().catch(() => false)); t += 50) await sleep(50);
  let last = Date.now();
  const onResize = () => (last = Date.now());
  window.addEventListener('resize', onResize);
  const start = Date.now();
  while (Date.now() - last < 250 && Date.now() - start < 1500) await sleep(50);
  window.removeEventListener('resize', onResize);
}

export async function exitFullscreen(): Promise<void> {
  const w = nativeWindow();
  if (w) {
    await w.setFullscreen(false);
    await settleAfterNativeFullscreen();
    return;
  }
  if (document.fullscreenElement) await document.exitFullscreen().catch(() => undefined);
}

/** Switch to any screen mode, keeping store and browser/window state in sync. */
export async function goToScreenMode(mode: ScreenMode): Promise<void> {
  const { screenMode, setScreenMode } = useUiStore.getState();
  if (mode === screenMode) return;
  if (mode === 'fullscreen') {
    if (await enterFullscreen()) setScreenMode('fullscreen');
    return;
  }
  // Default and mini: leave fullscreen first; the stage effect then sizes (and, for mini, floats) the native window.
  if (screenMode === 'fullscreen') {
    switching = true;
    try {
      await exitFullscreen();
    } finally {
      switching = false;
    }
  }
  setScreenMode(mode);
}

/** True while goToScreenMode is leaving fullscreen itself, so the resize watcher doesn't also sync the mode. */
let switching = false;

/** The fullscreen button: default ↔ fullscreen (from the mini player it returns to default). */
export async function toggleScreenMode(): Promise<void> {
  await goToScreenMode(useUiStore.getState().screenMode === 'default' ? 'fullscreen' : 'default');
}

/** The mini player button: in and out of the mini player. */
export async function toggleMiniPlayer(): Promise<void> {
  await goToScreenMode(useUiStore.getState().screenMode === 'mini' ? 'default' : 'mini');
}

/**
 * Computes the locked stage. The `default` stage depends only on the display
 * (recomputed when the display/orientation changes), never on window resizes;
 * window resizes only change the uniform fit-scale.
 */
export function useStageLayout(): StageLayout {
  const mode = useUiStore((s) => s.screenMode);
  const [display, setDisplay] = useState(displaySize);
  const [viewport, setViewport] = useState(viewportSize);

  const layout = computeLayout(mode, display, viewport);
  const { width: stageW, height: stageH } = layout.stage;

  // Native app: in default and mini modes the window itself is locked to the stage size.
  useEffect(() => {
    if (mode === 'fullscreen' || !nativeWindow()) return;
    void lockNativeWindow(stageW, stageH, { mini: mode === 'mini' });
  }, [mode, stageW, stageH]);

  useEffect(() => {
    const onResize = () => {
      setViewport(viewportSize());
      // Leaving native fullscreen with the green button or Esc: sync back to default.
      const w = nativeWindow();
      if (w && !switching && useUiStore.getState().screenMode === 'fullscreen') {
        void w.isFullscreen().then((fs) => {
          // Re-check: the mode may have moved on (e.g. to the mini player) while this was in flight.
          if (!fs && !switching && useUiStore.getState().screenMode === 'fullscreen') useUiStore.getState().setScreenMode('default');
        });
      }
    };
    const onDisplay = () => setDisplay(displaySize());
    const onFs = () => {
      // Esc / browser UI exit → sync back to default.
      if (!document.fullscreenElement && useUiStore.getState().screenMode === 'fullscreen') useUiStore.getState().setScreenMode('default');
      onResize();
    };
    window.addEventListener('resize', onResize);
    document.addEventListener('fullscreenchange', onFs);
    const orient = typeof screen !== 'undefined' ? screen.orientation : undefined;
    orient?.addEventListener?.('change', onDisplay);
    // Moving the window to another monitor changes devicePixelRatio / screen size.
    const dpr = typeof matchMedia === 'function' ? matchMedia(`(resolution: ${window.devicePixelRatio}dppx)`) : null;
    dpr?.addEventListener?.('change', onDisplay);
    return () => {
      window.removeEventListener('resize', onResize);
      document.removeEventListener('fullscreenchange', onFs);
      orient?.removeEventListener?.('change', onDisplay);
      dpr?.removeEventListener?.('change', onDisplay);
    };
  }, []);

  return layout;
}
