import type { CSSProperties, ReactNode } from 'react';
import { useStageLayout } from '../../platform/screenMode.web';
import { isTauri } from '../../platform/tauri';

/**
 * Locked stage. In `default` mode its size comes from the display, never from
 * the window: a smaller window scales it uniformly, a larger one letterboxes
 * it. Layout inside never reflows on window resize.
 *
 * Positioned on whole CSS pixels: centring with `translate(-50%, -50%)` lands
 * on half pixels whenever the stage or window has an odd size, which makes
 * WebKit (Tauri on macOS) rasterise all text and hairlines blurry.
 */
export function Stage({ children }: { children: ReactNode }) {
  const layout = useStageLayout();
  const { stage, scale, mode, compact } = layout;
  const native = isTauri();
  // Browser mini player is pinned to the page corner by CSS; everything else is centred here.
  const pinnedByCss = mode === 'mini' && !native;
  const vw = typeof window === 'undefined' ? stage.width : window.innerWidth;
  const vh = typeof window === 'undefined' ? stage.height : window.innerHeight;
  const style: CSSProperties = {
    width: stage.width,
    height: stage.height,
    ...(pinnedByCss
      ? {}
      : {
          left: Math.round((vw - stage.width) / 2),
          top: Math.round((vh - stage.height) / 2),
          transform: scale < 1 ? `scale(${scale})` : undefined,
        }),
  };
  return (
    <div className={`stage-viewport${native ? ' is-native' : ''}`} data-screen-mode={mode}>
      <div className={`stage${compact ? ' stage--compact' : ''}`} data-testid="stage" data-screen-mode={mode} style={style}>
        {children}
      </div>
    </div>
  );
}
