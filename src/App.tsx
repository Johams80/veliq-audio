import { useEffect, type JSX } from 'react';
import { useShallow } from 'zustand/react/shallow';
import { APP_CONFIG, type TabId } from './config/app.config';
import { applyTheme } from './config/theme';
import { BrandMark } from './components/shell/BrandMark';
import { FileDrop, ImportMenu } from './components/shell/FileDrop';
import { Stage } from './components/shell/Stage';
import { Tabs } from './components/shell/Tabs';
import { Icon, ICONS } from './components/transport/PlaybackControls';
import { PlayerBar } from './components/transport/PlayerBar';
import { toggleMiniPlayer, toggleScreenMode } from './platform/screenMode.web';
import { MiniPlayer } from './components/transport/MiniPlayer';
import { restoreLastTrack, useEngineStore, wireEngineEvents } from './state/engine.store';
import { useLibraryStore } from './state/library.store';
import { useUiStore } from './state/ui.store';
import { ListenView } from './views/listen/ListenView';
import { SettingsView } from './views/settings/SettingsView';
import { SoundView } from './views/sound/SoundView';
import { StudioToolbar, StudioView } from './views/studio/StudioView';

const VIEWS: Record<TabId, () => JSX.Element> = {
  listen: ListenView,
  sound: SoundView,
  studio: StudioView,
  settings: SettingsView,
};

const TAB_ICONS = {
  listen: <Icon d={ICONS.listen} />,
  sound: <Icon d={ICONS.sound} />,
  studio: <Icon d={ICONS.studio} />,
  settings: <Icon d={ICONS.settings} />,
};

export function App() {
  const ui = useUiStore(
    useShallow((s) => ({
      activeTab: s.activeTab,
      subTab: s.subTab,
      screenMode: s.screenMode,
      theme: s.theme,
      setTab: s.setTab,
      setSubTab: s.setSubTab,
    })),
  );
  const theme = ui.theme;
  // Select primitives separately (a fresh object per render would re-trigger the store subscription).
  const nTracks = useLibraryStore((s) => s.items.length);
  const nFavorites = useLibraryStore((s) => s.favorites.length);
  const nPlaylists = useLibraryStore((s) => s.playlists.length);
  const counts = { tracks: nTracks, favorites: nFavorites, playlists: nPlaylists };

  useEffect(() => {
    applyTheme(theme);
  }, [theme]);

  useEffect(() => {
    wireEngineEvents();
    const st = useEngineStore.getState();
    st.refreshCapabilities();
    restoreLastTrack();
    return st.startRouteWatcher();
  }, []);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      if (target && (target.tagName === 'INPUT' || target.tagName === 'SELECT' || target.tagName === 'BUTTON' || target.getAttribute('role') === 'slider')) return;
      if (e.key === 'Escape' && useUiStore.getState().screenMode === 'mini') {
        void toggleMiniPlayer();
        return;
      }
      if (e.code === 'Space') {
        e.preventDefault();
        void useEngineStore.getState().togglePlay();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  const View = VIEWS[ui.activeTab];
  const subTabs = APP_CONFIG.subTabs[ui.activeTab];
  const activeSub = ui.subTab[ui.activeTab];
  const sectionLabel = APP_CONFIG.tabs.find((t) => t.id === ui.activeTab)?.label;

  if (ui.screenMode === 'mini') {
    return (
      <Stage>
        <MiniPlayer />
      </Stage>
    );
  }

  return (
    <Stage>
      <FileDrop>
        <div className="app">
          <header className="app__header">
            <BrandMark />
            <nav className="app__nav" aria-label="Main">
              <Tabs tabs={APP_CONFIG.tabs} active={ui.activeTab} onSelect={(id) => ui.setTab(id as TabId)} ariaLabel="Main sections" level="top" idPrefix="top" icons={TAB_ICONS} />
            </nav>
            <div className="app__actions">
              <ImportMenu className="btn btn--ghost" label={<><Icon d={ICONS.import} /> Import</>} />
              <button type="button" className="btn btn--ghost" onClick={() => void toggleMiniPlayer()} aria-label="Switch to mini player" title="Mini player" data-testid="mini-player-toggle">
                <Icon d={ICONS.mini} />
                <span className="hide-compact">Mini player</span>
              </button>
              <button
                type="button"
                className={`btn btn--ghost${ui.screenMode === 'fullscreen' ? ' is-on' : ''}`}
                onClick={() => void toggleScreenMode()}
                aria-label={ui.screenMode === 'default' ? 'Enter fullscreen' : 'Exit fullscreen'}
                data-testid="screen-mode-toggle"
              >
                <Icon d={ui.screenMode === 'default' ? ICONS.expand : ICONS.collapse} />
                <span className="hide-compact">{ui.screenMode === 'default' ? 'Full screen' : 'Exit full screen'}</span>
              </button>
            </div>
          </header>
          {subTabs.length > 0 && (
            <div className="app__subnav">
              <Tabs
                tabs={subTabs}
                active={activeSub}
                onSelect={(id) => ui.setSubTab(ui.activeTab, id)}
                ariaLabel={`${sectionLabel} views`}
                level="sub"
                idPrefix={`sub-${ui.activeTab}`}
                counts={ui.activeTab === 'listen' ? counts : undefined}
              />
              {ui.activeTab === 'studio' && <StudioToolbar />}
            </div>
          )}
          <main className="app__main" role="tabpanel" id={`top-panel-${ui.activeTab}`} aria-labelledby={`top-tab-${ui.activeTab}`}>
            <div
              {...(subTabs.length > 0 ? { role: 'tabpanel', id: `sub-${ui.activeTab}-panel-${activeSub}`, 'aria-labelledby': `sub-${ui.activeTab}-tab-${activeSub}` } : {})}
              className="app__subpanel"
            >
              <View />
            </div>
          </main>
          <PlayerBar />
        </div>
      </FileDrop>
    </Stage>
  );
}
