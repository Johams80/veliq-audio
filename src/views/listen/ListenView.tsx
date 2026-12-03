import { useUiStore } from '../../state/ui.store';
import { NowPlaying } from './NowPlaying';
import { PlaylistsView } from './PlaylistsView';
import { TrackTable } from './TrackTable';

export function ListenView() {
  const sub = useUiStore((s) => s.subTab.listen);
  return (
    <div className={`view${sub === 'nowPlaying' ? ' view--fit' : ''}`}>
      {sub === 'nowPlaying' && <NowPlaying />}
      {sub === 'tracks' && <TrackTable scope="all" />}
      {sub === 'favorites' && <TrackTable scope="favorites" />}
      {sub === 'playlists' && <PlaylistsView />}
    </div>
  );
}
