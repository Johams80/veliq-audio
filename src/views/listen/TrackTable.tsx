import { useMemo, useState } from 'react';
import { FilePickerButton } from '../../components/shell/FileDrop';
import { FavoriteButton, formatDuration, Icon, ICONS, qualityText } from '../../components/transport/PlaybackControls';
import { naturalCompare } from '../../audio/io/folderScan';
import { useEngineStore } from '../../state/engine.store';
import { useLibraryStore, type LibraryItem, type QualityTier } from '../../state/library.store';

type Sort = 'added' | 'title' | 'artist' | 'album' | 'duration' | 'loudness';
type Filter = 'all' | 'hires' | 'lossless' | 'lossy';

const PAGE = 100;
const FILTERS: { id: Filter; label: string }[] = [
  { id: 'all', label: 'All' },
  { id: 'hires', label: 'Hi-Res' },
  { id: 'lossless', label: 'Lossless' },
  { id: 'lossy', label: 'Lossy' },
];
const SORTS: { id: Sort; label: string }[] = [
  { id: 'added', label: 'Date added' },
  { id: 'title', label: 'Title' },
  { id: 'artist', label: 'Artist' },
  { id: 'album', label: 'Album' },
  { id: 'duration', label: 'Duration' },
  { id: 'loudness', label: 'Loudness' },
];

const titleOf = (i: LibraryItem) => i.summary?.title ?? i.name.replace(/\.[^.]+$/, '');
const matchesTier = (t: QualityTier | undefined, f: Filter) => f === 'all' || t === f || (f === 'lossless' && t === 'hires');

export interface TrackTableProps {
  scope: 'all' | 'favorites' | { playlistKeys: string[]; title: string };
}

export function TrackTable({ scope }: TrackTableProps) {
  const items = useLibraryStore((s) => s.items);
  const favorites = useLibraryStore((s) => s.favorites);
  const playlists = useLibraryStore((s) => s.playlists);
  const loudness = useLibraryStore((s) => s.loudness);
  const currentId = useLibraryStore((s) => s.currentId);
  const scanning = useLibraryStore((s) => s.scanning);
  const storageStatus = useLibraryStore((s) => s.storageStatus);
  const skipped = useLibraryStore((s) => s.skipped);
  const playItem = useEngineStore((s) => s.playItem);
  const [query, setQuery] = useState('');
  const [filter, setFilter] = useState<Filter>('all');
  const [folder, setFolder] = useState('');
  const [sort, setSort] = useState<Sort>('added');
  const [desc, setDesc] = useState(false);
  const [page, setPage] = useState(0);

  const base = useMemo(() => {
    if (scope === 'all') return items;
    if (scope === 'favorites') {
      const f = new Set(favorites);
      return items.filter((i) => f.has(i.key));
    }
    return useLibraryStore.getState().itemsForKeys(scope.playlistKeys);
  }, [scope, items, favorites]);

  const folders = useMemo(() => [...new Set(base.map((i) => i.folder).filter(Boolean))].sort(naturalCompare), [base]);

  const rows = useMemo(() => {
    const q = query.trim().toLowerCase();
    const out = base.filter((i) => {
      if (folder && i.folder !== folder && !i.folder.startsWith(folder + '/')) return false;
      if (!matchesTier(i.summary?.tier, filter)) return false;
      if (!q) return true;
      return [titleOf(i), i.summary?.artist, i.summary?.album, i.path].some((v) => v?.toLowerCase().includes(q));
    });
    if (sort !== 'added' || desc) {
      const key = (i: LibraryItem): string | number =>
        sort === 'title' ? titleOf(i) : sort === 'artist' ? (i.summary?.artist ?? '') : sort === 'album' ? (i.summary?.album ?? '') : sort === 'duration' ? (i.summary?.durationSec ?? -1) : sort === 'loudness' ? (loudness[i.key] ?? -999) : 0;
      if (sort !== 'added') out.sort((a, b) => {
        const ka = key(a);
        const kb = key(b);
        return typeof ka === 'number' && typeof kb === 'number' ? ka - kb : naturalCompare(String(ka), String(kb));
      });
      if (desc) out.reverse();
    }
    return out;
  }, [base, query, filter, folder, sort, desc, loudness]);

  const pages = Math.max(1, Math.ceil(rows.length / PAGE));
  const pageRows = rows.slice(page * PAGE, page * PAGE + PAGE);
  const total = rows.reduce((s, i) => s + (i.summary?.durationSec ?? 0), 0);
  const title = scope === 'all' ? 'Library' : scope === 'favorites' ? 'Favorites' : scope.title;

  const playAll = async (shuffle: boolean) => {
    if (rows.length === 0) return;
    const lib = useLibraryStore.getState();
    lib.setQueue(rows.map((r) => r.id));
    if (shuffle !== lib.shuffle) lib.toggleShuffle();
    const first = shuffle ? rows[Math.floor(Math.random() * rows.length)] : rows[0];
    await playItem(first);
  };

  return (
    <div className="tracks">
      <header className="section-head">
        <h2>{title}</h2>
        <span className="chip mono">
          {rows.length} tracks · {formatDuration(total)}
        </span>
        {scanning > 0 && <span className="muted small">Reading tags… {scanning} left</span>}
        <span className="section-head__actions">
          <button type="button" className="btn" onClick={() => void playAll(false)} disabled={rows.length === 0}>
            <Icon d={ICONS.play} filled /> Play
          </button>
          <button type="button" className="btn" onClick={() => void playAll(true)} disabled={rows.length === 0}>
            <Icon d={ICONS.shuffle} /> Shuffle
          </button>
          {scope === 'all' && (
            <>
              <FilePickerButton mode="files" label={<><Icon d={ICONS.import} /> Import files</>} />
              <FilePickerButton mode="folder" label={<><Icon d={ICONS.folder} /> Import folder</>} />
            </>
          )}
        </span>
      </header>
      {scope === 'all' && storageStatus === 'saving' && <p className="muted small" role="status">Saving library…</p>}
      {scope === 'all' && storageStatus === 'unavailable' && (
        <p className="notice small" role="alert">Library storage is unavailable. Recent imports may need to be added again.</p>
      )}

      <div className="toolbar">
        <input className="search" type="search" placeholder="Search tracks, artists, albums…" value={query} onChange={(e) => (setQuery(e.target.value), setPage(0))} aria-label="Search" />
        <div className="segmented" role="radiogroup" aria-label="Quality filter">
          {FILTERS.map((f) => (
            <button key={f.id} type="button" role="radio" aria-checked={filter === f.id} className={filter === f.id ? 'is-on' : undefined} onClick={() => (setFilter(f.id), setPage(0))}>
              <span className="led" aria-hidden="true" />
              {f.label}
            </button>
          ))}
        </div>
        {folders.length > 0 && (
          <select className="select" value={folder} onChange={(e) => (setFolder(e.target.value), setPage(0))} aria-label="Folder">
            <option value="">All folders</option>
            {folders.map((f) => (
              <option key={f} value={f}>
                {f}
              </option>
            ))}
          </select>
        )}
        <select className="select" value={sort} onChange={(e) => setSort(e.target.value as Sort)} aria-label="Sort by">
          {SORTS.map((s) => (
            <option key={s.id} value={s.id}>
              {s.label}
            </option>
          ))}
        </select>
        <button type="button" className="btn btn--icon-only" onClick={() => setDesc(!desc)} aria-label={desc ? 'Sort ascending' : 'Sort descending'}>
          {desc ? '↓' : '↑'}
        </button>
      </div>

      {skipped.count > 0 && scope === 'all' && (
        <p className="muted small">
          Skipped {skipped.count} non-audio file{skipped.count === 1 ? '' : 's'} (e.g. {skipped.examples.join(', ')}).
        </p>
      )}

      {rows.length === 0 ? (
        <div className="empty-state">
          <p>{base.length === 0 ? (scope === 'favorites' ? 'No favorites yet — tap the heart on any track.' : 'No tracks here yet. Import files or a whole folder.') : 'Nothing matches these filters.'}</p>
        </div>
      ) : (
        <div className="table-wrap">
          <table className="table table--tracks">
            <thead>
              <tr>
                <th className="col-n">#</th>
                <th>Title</th>
                <th className="col-album">Album</th>
                <th className="col-quality">Quality</th>
                <th className="col-num">LUFS</th>
                <th className="col-num">Time</th>
                <th aria-label="Actions" />
              </tr>
            </thead>
            <tbody>
              {pageRows.map((i, n) => {
                const s = i.summary;
                const lufs = loudness[i.key];
                return (
                  <tr
                    key={i.id}
                    className={[i.id === currentId ? 'is-current' : '', i.missing ? 'is-missing' : ''].filter(Boolean).join(' ') || undefined}
                    title={i.missing ? 'File not found on disk (moved, renamed or deleted). Rescan in Settings → Library, or import its folder again.' : undefined}
                    onDoubleClick={() => void playItem(i)}
                  >
                    <td className="col-n mono muted">{page * PAGE + n + 1}</td>
                    <td>
                      <button type="button" className="track-cell" onClick={() => void playItem(i)} title={`Play ${titleOf(i)}`}>
                        <span className="track-cell__title">
                          {i.missing && <span className="missing-badge">Missing</span>}
                          {titleOf(i)}
                        </span>
                        <span className="track-cell__artist">{s?.artist ?? (s ? 'Unknown artist' : i.folder)}</span>
                      </button>
                    </td>
                    <td className="col-album">{s?.album ?? '—'}</td>
                    <td className="col-quality mono">
                      {s ? (
                        <>
                          <span className={`dot dot--${s.tier}`} aria-hidden="true" />
                          {qualityText(s)}
                        </>
                      ) : (
                        <span className="muted">…</span>
                      )}
                    </td>
                    <td className="col-num mono" title={lufs === undefined ? 'Measured when the track is first played' : 'Integrated loudness (BS.1770)'}>
                      {lufs === undefined ? '—' : lufs.toFixed(1)}
                    </td>
                    <td className="col-num mono">
                      {s?.durationEstimated ? '~' : ''}
                      {formatDuration(s?.durationSec)}
                    </td>
                    <td className="row-actions-cell">
                      <div className="row-actions">
                        <FavoriteButton trackKey={i.key} />
                        <select
                          className="select select--mini"
                          value=""
                          aria-label={`More actions for ${titleOf(i)}`}
                          onChange={(e) => {
                            const v = e.target.value;
                            const lib = useLibraryStore.getState();
                            if (v === 'queue') lib.enqueue(i.id);
                            else if (v === 'remove') lib.remove(i.id);
                            else if (v.startsWith('pl:')) lib.addToPlaylist(v.slice(3), [i.key]);
                            else if (v === 'newpl') lib.createPlaylist(titleOf(i), [i.key]);
                            e.target.value = '';
                          }}
                        >
                          <option value="">⋯</option>
                          <option value="queue">Add to queue</option>
                          {playlists.map((p) => (
                            <option key={p.id} value={`pl:${p.id}`}>
                              Add to “{p.name}”
                            </option>
                          ))}
                          <option value="newpl">New playlist from track</option>
                          {scope === 'all' && <option value="remove">Remove from library</option>}
                        </select>
                      </div>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
      {pages > 1 && (
        <div className="pager">
          <span className="muted small">
            {page * PAGE + 1}–{Math.min(rows.length, page * PAGE + PAGE)} of {rows.length}
          </span>
          <button type="button" className="btn btn--icon-only" onClick={() => setPage(page - 1)} disabled={page === 0} aria-label="Previous page">
            ‹
          </button>
          <button type="button" className="btn btn--icon-only" onClick={() => setPage(page + 1)} disabled={page >= pages - 1} aria-label="Next page">
            ›
          </button>
        </div>
      )}
    </div>
  );
}
