import { useState } from 'react';
import { formatDuration, Icon, ICONS } from '../../components/transport/PlaybackControls';
import { useEngineStore } from '../../state/engine.store';
import { getLibraryIndex, useLibraryStore } from '../../state/library.store';
import { TrackTable } from './TrackTable';

/**
 * Playlists are stored by track identity (relative path + size), so they
 * survive reloads; their tracks become playable once the files are imported
 * again in the session (browsers can't reopen files on their own).
 */
export function PlaylistsView() {
  const playlists = useLibraryStore((s) => s.playlists);
  const items = useLibraryStore((s) => s.items);
  const queue = useLibraryStore((s) => s.queue);
  const playItem = useEngineStore((s) => s.playItem);
  const [openId, setOpenId] = useState<string | null>(null);
  const [draft, setDraft] = useState<string | null>(null);
  const [renaming, setRenaming] = useState<string | null>(null);
  const { byKey } = getLibraryIndex(items);
  const lib = useLibraryStore.getState;

  const open = playlists.find((p) => p.id === openId);
  if (open) {
    const available = open.keys.filter((k) => byKey.has(k)).length;
    return (
      <div className="tracks">
        <div className="row row--tight">
          <button type="button" className="btn btn--small" onClick={() => setOpenId(null)}>
            ← All playlists
          </button>
          {renaming === open.id ? (
            <form
              className="row row--tight"
              onSubmit={(e) => {
                e.preventDefault();
                const name = new FormData(e.currentTarget).get('name');
                lib().renamePlaylist(open.id, String(name ?? ''));
                setRenaming(null);
              }}
            >
              <input name="name" className="search search--small" defaultValue={open.name} autoFocus aria-label="Playlist name" />
              <button type="submit" className="btn btn--small">
                Save
              </button>
            </form>
          ) : (
            <button type="button" className="btn btn--small" onClick={() => setRenaming(open.id)}>
              Rename
            </button>
          )}
          <button
            type="button"
            className="btn btn--small btn--danger"
            onClick={() => {
              lib().deletePlaylist(open.id);
              setOpenId(null);
            }}
          >
            <Icon d={ICONS.trash} /> Delete
          </button>
          {available < open.keys.length && (
            <span className="muted small">
              {open.keys.length - available} of {open.keys.length} tracks aren’t in this session — import their folder to play them.
            </span>
          )}
        </div>
        <TrackTable scope={{ playlistKeys: open.keys, title: open.name }} />
      </div>
    );
  }

  return (
    <div className="tracks">
      <header className="section-head">
        <h2>Playlists</h2>
        <span className="chip mono">{playlists.length} playlists</span>
        <span className="section-head__actions">
          {draft === null ? (
            <button type="button" className="btn" onClick={() => setDraft('')}>
              <Icon d={ICONS.plus} /> New playlist
            </button>
          ) : (
            <form
              className="row row--tight"
              onSubmit={(e) => {
                e.preventDefault();
                lib().createPlaylist(draft || 'Untitled playlist');
                setDraft(null);
              }}
            >
              <input className="search search--small" value={draft} onChange={(e) => setDraft(e.target.value)} placeholder="Playlist name" autoFocus aria-label="New playlist name" />
              <button type="submit" className="btn btn--small">
                Create
              </button>
              <button type="button" className="btn btn--small" onClick={() => setDraft(null)}>
                Cancel
              </button>
            </form>
          )}
          <button
            type="button"
            className="btn"
            disabled={queue.length === 0}
            onClick={() => lib().createPlaylist(`Queue ${new Date().toLocaleDateString()}`, queue.map((id) => items.find((i) => i.id === id)?.key ?? '').filter(Boolean))}
          >
            <Icon d={ICONS.queue} /> Save queue
          </button>
        </span>
      </header>
      {playlists.length === 0 ? (
        <div className="empty-state">
          <p>No playlists yet. Create one, or save the current queue.</p>
        </div>
      ) : (
        <div className="card-grid">
          {playlists.map((p) => {
            const tracks = p.keys.map((k) => byKey.get(k)).filter((i) => i !== undefined);
            const dur = tracks.reduce((s, t) => s + (t.summary?.durationSec ?? 0), 0);
            return (
              <div key={p.id} className="playlist-card card">
                <button type="button" className="playlist-card__open" onClick={() => setOpenId(p.id)} aria-label={`Open ${p.name}`}>
                  <span className="icon-tile">
                    <Icon d={ICONS.queue} />
                  </span>
                  <span className="playlist-card__name">{p.name}</span>
                  <span className="chip mono">
                    {p.keys.length} tracks{tracks.length < p.keys.length ? ` (${tracks.length} here)` : ''} · {formatDuration(dur)}
                  </span>
                </button>
                <button type="button" className="btn btn--small playlist-card__play" disabled={tracks.length === 0} onClick={() => {
                  lib().setQueue(tracks.map((t) => t.id));
                  void playItem(tracks[0]);
                }} aria-label={`Play ${p.name}`}>
                  <Icon d={ICONS.play} filled /> Play
                </button>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
