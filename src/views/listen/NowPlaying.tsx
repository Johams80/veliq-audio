import { ClipChip } from '../../components/sound/GainStagingStrip';
import { useEngineStore } from '../../state/engine.store';
import { getLibraryIndex, useLibraryStore } from '../../state/library.store';
import { useUiStore } from '../../state/ui.store';
import { FilePickerButton } from '../../components/shell/FileDrop';
import { Artwork, formatDuration, Icon, ICONS, qualityText } from '../../components/transport/PlaybackControls';

const stripExt = (name: string) => name.replace(/\.[^.]+$/, '');
const fmt = (v: number | undefined, unit: string) => (v === undefined || !Number.isFinite(v) ? '—' : `${v.toFixed(1)} ${unit}`);

export function NowPlaying() {
  const track = useEngineStore((s) => s.track);
  const analysis = useEngineStore((s) => s.analysis);
  const status = useEngineStore((s) => s.status);
  const error = useEngineStore((s) => s.error);
  const tone = useEngineStore((s) => s.tone);
  const staging = useEngineStore((s) => s.staging);
  const normalize = useEngineStore((s) => s.normalize);
  const limiterEnabled = useEngineStore((s) => s.limiterEnabled);
  const ceiling = useEngineStore((s) => s.ceilingDbtp);
  const playItem = useEngineStore((s) => s.playItem);
  const items = useLibraryStore((s) => s.items);
  const queue = useLibraryStore((s) => s.queue);
  const currentId = useLibraryStore((s) => s.currentId);
  const lib = useLibraryStore.getState;
  const goSound = () => useUiStore.getState().setTab('sound');

  if (!track) {
    return (
      <div className="np-empty">
        <Artwork url={null} size={180} alt="" />
        <h2>{status === 'loading' ? 'Loading…' : 'Drop music here'}</h2>
        <p className="muted">Files or whole folders — WAV, FLAC, MP3, OGG, AAC/M4A.</p>
        <div className="row row--center">
          <FilePickerButton mode="files" className="btn btn--primary" label={<><Icon d={ICONS.import} /> Import files</>} />
          <FilePickerButton mode="folder" label={<><Icon d={ICONS.folder} /> Import folder</>} />
        </div>
        {error && (
          <p className="console__error" role="alert">
            {error}
          </p>
        )}
      </div>
    );
  }

  const m = track.metadata;
  const L = analysis?.loudness;
  const { byId } = getLibraryIndex(items);
  const curIdx = currentId ? queue.indexOf(currentId) : -1;
  const gain = normalize.gainDb;
  const toneFlat = tone.bassDb === 0 && tone.trebleDb === 0 && tone.balance === 0;
  const soundSummary = [
    toneFlat ? 'Tone flat' : `Bass ${tone.bassDb > 0 ? '+' : ''}${tone.bassDb.toFixed(1)} · Treble ${tone.trebleDb > 0 ? '+' : ''}${tone.trebleDb.toFixed(1)} dB`,
    !normalize.enabled
      ? 'Normalize off'
      : normalize.mode === 'maxClean'
        ? `Max clean ${gain >= 0 ? '+' : ''}${gain.toFixed(1)} dB${staging.expectedPeakDbtp !== null ? ` (peaks ${staging.expectedPeakDbtp.toFixed(1)} dBTP, no limiting)` : ''}`
        : `Normalize ${gain >= 0 ? '+' : ''}${gain.toFixed(1)} dB ${staging.headroomLimited ? `(short of ${normalize.targetLufs} LUFS)` : `to ${normalize.targetLufs} LUFS`}${staging.limitingDb > 0.05 ? `, limiting ${staging.limitingDb.toFixed(1)} dB` : ''}`,
    limiterEnabled ? `Safety limiter ${ceiling.toFixed(1)} dBTP` : 'Limiter off',
  ];

  return (
    <div className="np">
      {track.artworkUrl && <div className="np__ambient" style={{ backgroundImage: `url("${track.artworkUrl}")` }} aria-hidden="true" />}
      <header className="np__head">
        <div className="np-kicker">{m.album ?? (status === 'playing' ? 'Now playing' : 'Paused')}</div>
        <h1 className="np-title" title={m.title ?? track.fileName}>
          {m.title ?? stripExt(track.fileName)}
        </h1>
        <div className="np-artist">{m.artist ?? 'Unknown artist'}</div>
        <div className="np-chips">
          <span className={`chip chip--${m.lossless ? 'lossless' : 'lossy'}`}>{m.lossless ? 'Lossless' : 'Lossy'}</span>
          <span className="chip mono">{qualityText(m)}</span>
          <span className="chip mono">{L ? `${fmt(L.integratedLufs, 'LUFS')} · LRA ${L.loudnessRangeLu.toFixed(1)}` : 'Measuring loudness…'}</span>
          {L && <span className="chip mono">TP {fmt(L.truePeakDbtp, 'dBTP')}</span>}
          <ClipChip />
          {track.resampledOnDecode && <span className="chip chip--warn">Resampled to {track.contextRate / 1000} kHz</span>}
        </div>
      </header>

      <div className="np__art">
        <Artwork url={track.artworkUrl} size={480} fill alt={`${m.album ?? m.title ?? track.fileName} cover`} />
      </div>

      <section className="np__queue card" aria-label="Play queue">
        <header className="card__head">
          <span className="eyebrow">Play queue</span>
          <span className="row row--tight">
            <button type="button" className="btn btn--small" onClick={() => lib().createPlaylist(`Queue ${new Date().toLocaleDateString()}`, queue.map((id) => byId.get(id)?.key ?? '').filter(Boolean))} disabled={queue.length === 0}>
              Save as playlist
            </button>
            <button type="button" className="btn btn--small" onClick={() => lib().clearQueue()} disabled={queue.length <= 1}>
              Clear
            </button>
          </span>
        </header>
        <ol className="np-queue">
          {queue.map((id, n) => {
            const it = byId.get(id);
            if (!it) return null;
            const current = id === currentId;
            return (
              <li key={id} className={current ? 'is-current' : undefined}>
                <button type="button" onClick={() => !current && void playItem(it)} aria-current={current || undefined}>
                  <span className="np-queue__text">
                    <span className="np-queue__name">{it.summary?.title ?? stripExt(it.name)}</span>
                    <span className="np-queue__artist">{it.summary?.artist ?? (it.summary ? 'Unknown artist' : it.folder.split('/').pop())}</span>
                  </span>
                  {n === curIdx + 1 && <span className="np-queue__next">Next</span>}
                  <span className="np-queue__time mono">{formatDuration(it.summary?.durationSec)}</span>
                </button>
              </li>
            );
          })}
        </ol>
      </section>

      <div className="np__sound card">
        <strong>{toneFlat && Math.abs(gain) < 0.05 ? 'Bit-exact path' : 'Adjusted'}</strong>
        {soundSummary.map((t) => (
          <span key={t} className="muted">
            {t}
          </span>
        ))}
        <button type="button" className="btn btn--small np__sound-btn" onClick={goSound}>
          <Icon d={ICONS.sound} /> Sound controls
        </button>
      </div>
    </div>
  );
}
