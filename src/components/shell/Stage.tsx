import type { ReactNode } from 'react';
import { useStageLayout } from '../../platform/screenMode.web';
import { isTauri } from '../../platform/tauri';

/**
 * Locked stage. In `default` mode its size comes from the display, never from
 * the window: a smaller window scales it uniformly, a larger one letterboxes
 * it. Layout inside never reflows on window resize.
 */
export function Stage({ children }: { children: ReactNode }) {
  const layout = useStageLayout();
  const { stage, scale, mode, compact } = layout;
  return (
    <div className={`stage-viewport${isTauri() ? ' is-native' : ''}`} data-screen-mode={mode}>
      <div
        className={`stage${compact ? ' stage--compact' : ''}`}
        data-testid="stage"
        data-screen-mode={mode}
        style={{
          width: stage.width,
          height: stage.height,
          transform: `translate(-50%, -50%)${scale < 1 ? ` scale(${scale})` : ''}`,
        }}
      >
        {children}
      </div>
    </div>
  );
}
