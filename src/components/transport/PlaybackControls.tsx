import type { ReactNode } from 'react';
import { APP_CONFIG } from '../../config/app.config';
import { BRAND } from '../../config/brand';
import { useEngineStore } from '../../state/engine.store';
import { useLibraryStore } from '../../state/library.store';
import { useUiStore } from '../../state/ui.store';
import { HardwareKnob } from '../hardware/HardwareKnob';

const V = APP_CONFIG.audio.volume;

export function Icon({ d, filled = false }: { d: string; filled?: boolean }) {
  return (
    <svg viewBox="0 0 24 24" className={filled ? 'ico ico--fill' : 'ico'} aria-hidden="true">
      <path d={d} />
    </svg>
  );
}

export const ICONS = {
  prev: 'M6 5h2v14H6zM20 5v14L9 12z',
  next: 'M16 5h2v14h-2zM4 5v14l11-7z',
  play: 'M8 5v14l11-7z',
  pause: 'M7 5h3.5v14H7zM13.5 5H17v14h-3.5z',
  shuffle: 'M16 3h5v5M4 20 21 3M21 16v5h-5M15 15l6 6M4 4l5 5',
  repeat: 'M17 2l4 4-4 4M3 11V9a3 3 0 0 1 3-3h15M7 22l-4-4 4-4M21 13v2a3 3 0 0 1-3 3H3',
  queue: 'M3 6h13M3 12h9M3 18h9M17 11v8M17 19a2 2 0 1 1-2-2h2',
  heart: 'M12 20s-7-4.4-7-10a4 4 0 0 1 7-2.6A4 4 0 0 1 19 10c0 5.6-7 10-7 10z',
  import: 'M12 15V3M7 8l5-5 5 5M4 15v4a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-4',
  folder: 'M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z',
  expand: 'M4 9V4h5M20 9V4h-5M4 15v5h5M20 15v5h-5',
  collapse: 'M9 4v5H4M15 4v5h5M9 20v-5H4M15 20v-5h5',
  listen: 'M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18zM12 9a3 3 0 1 0 0 6 3 3 0 0 0 0-6z',
  sound: 'M4 10v4M8 7v10M12 4v16M16 7v10M20 10v4',
  studio: 'M4 6h10M18 6h2M4 12h4M12 12h8M4 18h12M20 18h0M14 4v4M8 10v4M16 16v4',
  settings: 'M4 7h9M17 7h3M4 17h3M11 17h9M15 5v4M9 15v4',
  plus: 'M12 5v14M5 12h14',
  trash: 'M4 7h16M9 7V4h6v3M6 7l1 13h10l1-13',
  speaker: 'M4 9v6h4l5 4V5L8 9zM16 9a4 4 0 0 1 0 6M18.5 6.5a8 8 0 0 1 0 11',
  muted: 'M4 9v6h4l5 4V5L8 9zM16 9l5 6M21 9l-5 6',
} as const;

function IconButton({ label, onClick, active, disabled, children, className = '' }: { label: string; onClick(): void; active?: boolean; disabled?: boolean; children: ReactNode; className?: string }) {
  return (
    <button type="button" className={`round-btn ${className}${active ? ' is-active' : ''}`} onClick={onClick} disabled={disabled} aria-label={label} aria-pressed={active}>
      {children}
    </button>
  );
}

/** Shuffle · Prev · Play/Pause · Next · Repeat · Queue — the bottom player's transport. */
export function PlaybackButtons({ compact = false }: { compact?: boolean }) {
  const status = useEngineStore((s) => s.status);
  const hasTrack = useEngineStore((s) => s.track !== null);
  const togglePlay = useEngineStore((s) => s.togglePlay);
  const skip = useEngineStore((s) => s.skip);
  const shuffle = useLibraryStore((s) => s.shuffle);
  const repeat = useLibraryStore((s) => s.repeat);
  const toggleShuffle = useLibraryStore((s) => s.toggleShuffle);
  const cycleRepeat = useLibraryStore((s) => s.cycleRepeat);
  const playing = status === 'playing';
  const showQueue = () => {
    useUiStore.getState().setTab('listen');
    useUiStore.getState().setSubTab('listen', 'nowPlaying');
  };

  return (
    <div className="play-buttons">
      {!compact && (
        <IconButton label={`Shuffle ${shuffle ? 'on' : 'off'}`} onClick={toggleShuffle} active={shuffle}>
          <Icon d={ICONS.shuffle} />
        </IconButton>
      )}
      <IconButton label="Previous track" onClick={() => void skip(-1)} disabled={!hasTrack}>
        <Icon d={ICONS.prev} filled />
      </IconButton>
      <IconButton label={playing ? 'Pause' : 'Play'} onClick={() => void togglePlay()} disabled={!hasTrack} className="round-btn--play">
        <Icon d={playing ? ICONS.pause : ICONS.play} filled />
      </IconButton>
      <IconButton label="Next track" onClick={() => void skip(1)} disabled={!hasTrack}>
        <Icon d={ICONS.next} filled />
      </IconButton>
      {!compact && (
        <>
          <IconButton label={`Repeat ${repeat}`} onClick={cycleRepeat} active={repeat !== 'off'} className={repeat === 'one' ? 'is-repeat-one' : ''}>
            <Icon d={ICONS.repeat} />
          </IconButton>
          <IconButton label="Show queue" onClick={showQueue}>
            <Icon d={ICONS.queue} />
          </IconButton>
        </>
      )}
    </div>
  );
}

export function VolumeKnob({ size = 72 }: { size?: number }) {
  const volumeDb = useEngineStore((s) => s.volumeDb);
  const setVolumeDb = useEngineStore((s) => s.setVolumeDb);
  return (
    <HardwareKnob
      label="Volume"
      value={volumeDb}
      min={V.minDb}
      max={V.maxDb}
      defaultValue={V.defaultDb}
      step={0.5}
      size={size}
      onChange={setVolumeDb}
      format={(v) => (v <= V.minDb ? '−∞ dB' : v === 0 ? '0 dB' : `${v.toFixed(1)} dB`)}
      description="Playback volume. 0 dB plays the file at its own level."
    />
  );
}

let volumeBeforeMute: number = V.defaultDb;

/** Player-bar volume: speaker (mute) button, a properly sized knob, and a labelled dB readout. */
export function VolumeControl({ size = 66 }: { size?: number }) {
  const volumeDb = useEngineStore((s) => s.volumeDb);
  const setVolumeDb = useEngineStore((s) => s.setVolumeDb);
  const muted = volumeDb <= V.minDb;
  const hw = useEngineStore((s) => !!s.native?.hwVolume);
  const toggleMute = () => {
    if (muted) setVolumeDb(volumeBeforeMute > V.minDb ? volumeBeforeMute : V.defaultDb);
    else {
      volumeBeforeMute = volumeDb;
      setVolumeDb(V.minDb);
    }
  };
  return (
    <div
      className="vol-control"
      title={
        hw
          ? 'Device volume: VELIQ drives the output’s own volume control (the same one as the volume keys); the digital signal stays untouched.'
          : 'Digital volume in the VELIQ engine (this output has no hardware volume control).'
      }
    >
      <button type="button" className={`vol-control__mute${muted ? ' is-muted' : ''}`} onClick={toggleMute} aria-label={muted ? 'Unmute' : 'Mute'} aria-pressed={muted}>
        <Icon d={muted ? ICONS.muted : ICONS.speaker} />
      </button>
      <VolumeKnob size={size} />
      <div className="vol-control__text" aria-hidden="true">
        <span className="vol-control__label">{hw ? 'Device vol' : 'Volume'}</span>
        <span className="vol-control__value mono">{muted ? 'Muted' : volumeDb === 0 ? '0 dB' : `${volumeDb.toFixed(1)} dB`}</span>
      </div>
    </div>
  );
}

export function FavoriteButton({ trackKey, className = '' }: { trackKey: string | null; className?: string }) {
  const fav = useLibraryStore((s) => (trackKey ? s.favorites.includes(trackKey) : false));
  const toggle = useLibraryStore((s) => s.toggleFavorite);
  return (
    <button
      type="button"
      className={`fav-btn${fav ? ' is-on' : ''} ${className}`}
      onClick={() => trackKey && toggle(trackKey)}
      disabled={!trackKey}
      aria-pressed={fav}
      aria-label={fav ? 'Remove from favorites' : 'Add to favorites'}
    >
      <Icon d={ICONS.heart} filled={fav} />
    </button>
  );
}

/** Cover art, or a branded placeholder when the file has none. `fill` sizes it from CSS instead of `size`. */
export function Artwork({ url, size, alt, fill = false }: { url: string | null; size: number; alt: string; fill?: boolean }) {
  const dims = fill ? undefined : { width: size, height: size };
  if (url) return <img className={`artwork${fill ? ' artwork--fill' : ''}`} src={url} {...dims} alt={alt} />;
  const m = BRAND.mark;
  return (
    <div className={`artwork artwork--placeholder${fill ? ' artwork--fill' : ''}`} style={dims} role="img" aria-label="No embedded artwork">
      <svg viewBox={m.viewBox} width="34%" height="34%" aria-hidden="true">
        <path d={m.chevron} fill="none" stroke="var(--accent-primary)" strokeWidth={5} strokeLinecap="round" strokeLinejoin="round" />
        <circle cx={m.dot.cx} cy={m.dot.cy} r={m.dot.r} fill="var(--accent-secondary)" />
      </svg>
    </div>
  );
}

export function formatDuration(sec: number | undefined): string {
  if (sec === undefined || !Number.isFinite(sec)) return '—';
  const s = Math.round(sec);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const r = s % 60;
  return h ? `${h}:${String(m).padStart(2, '0')}:${String(r).padStart(2, '0')}` : `${m}:${String(r).padStart(2, '0')}`;
}

/** "FLAC · 24-bit · 96 kHz" / "MP3 · 44.1 kHz · 320 kbps" */
export function qualityText(q: { codec: string; sampleRate?: number; bitDepth?: number; bitrate?: number; lossless: boolean }): string {
  const parts = [q.codec];
  if (q.lossless && q.bitDepth) parts.push(`${q.bitDepth}-bit`);
  if (q.sampleRate) parts.push(`${q.sampleRate % 1000 === 0 ? q.sampleRate / 1000 : (q.sampleRate / 1000).toFixed(1)} kHz`);
  if (!q.lossless && q.bitrate) parts.push(`${Math.round(q.bitrate / 1000)} kbps`);
  return parts.join(' · ');
}
