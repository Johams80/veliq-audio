import { useEffect, useState } from 'react';
import { useUiStore } from '../state/ui.store';
import { computeLayout, type Size, type StageLayout } from './screenMode';
import { lockNativeWindow, nativeWindow } from './tauri';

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
    // Native app: real window fullscreen; the size lock is lifted.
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

export async function exitFullscreen(): Promise<void> {
  const w = nativeWindow();
  if (w) {
    await w.setFullscreen(false);
    return;
  }
  if (document.fullscreenElement) await document.exitFullscreen().catch(() => undefined);
}

/** Toggle between the only two modes, keeping store and browser state in sync. */
export async function toggleScreenMode(): Promise<void> {
  const { screenMode, setScreenMode } = useUiStore.getState();
  if (screenMode === 'default') {
    if (await enterFullscreen()) setScreenMode('fullscreen');
  } else {
    await exitFullscreen();
    setScreenMode('default');
  }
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

  // Native app: in default mode the window itself is locked to the stage size.
  useEffect(() => {
    if (mode !== 'default' || !nativeWindow()) return;
    void lockNativeWindow(stageW, stageH);
  }, [mode, stageW, stageH]);

  useEffect(() => {
    const onResize = () => {
      setViewport(viewportSize());
      // Leaving native fullscreen with the green button or Esc: sync back to default.
      const w = nativeWindow();
      if (w && useUiStore.getState().screenMode === 'fullscreen') {
        void w.isFullscreen().then((fs) => {
          if (!fs) useUiStore.getState().setScreenMode('default');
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
