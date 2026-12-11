import { useEngineStore } from '../../state/engine.store';
import { getLibraryIndex, useLibraryStore } from '../../state/library.store';
import { toggleMiniPlayer } from '../../platform/screenMode.web';
import { FavoriteButton, Icon, ICONS, PlaybackButtons, qualityText, VolumeControl } from './PlaybackControls';
import { SeekBar } from './SeekBar';

/**
 * Mini player screen mode: what's playing, seek, full-size transport and volume in a small window.
 * Everything else (tabs, sound controls, library) waits in the full player.
 */
export function MiniPlayer() {
  const track = useEngineStore((s) => s.track);
  const status = useEngineStore((s) => s.status);
  const seek = useEngineStore((s) => s.seek);
  const error = useEngineStore((s) => s.error);
  const currentKey = useLibraryStore((s) => (s.currentId ? getLibraryIndex(s.items).byId.get(s.currentId)?.key ?? null : null));
  const title = track ? (track.metadata.title ?? track.fileName.replace(/\.[^.]+$/, '')) : status === 'loading' ? 'Loading…' : 'Nothing playing';
  const sub = track ? `${track.metadata.artist ?? 'Unknown artist'} · ${qualityText(track.metadata)}` : 'Open the full player to import music';

  return (
    <section className="mini" aria-label="Mini player" data-testid="mini-player">
      <div className="mini__head">
        <div className="mini__text">
          <div className="mini__title" title={track?.fileName}>
            {title}
          </div>
          <div className={`mini__sub${error ? ' is-error' : ''}`} title={error ?? sub} role={error ? 'alert' : undefined}>
            {error ?? sub}
          </div>
        </div>
        <FavoriteButton trackKey={currentKey} />
        <button type="button" className="round-btn mini__expand" onClick={() => void toggleMiniPlayer()} aria-label="Open full player" title="Open full player (Esc)">
          <Icon d={ICONS.expand} />
        </button>
      </div>
      <SeekBar durationSec={track?.durationSec ?? 0} onSeek={seek} disabled={!track} showRemaining />
      <div className="mini__controls">
        <PlaybackButtons compact />
        <VolumeControl size={52} />
      </div>
    </section>
  );
}
