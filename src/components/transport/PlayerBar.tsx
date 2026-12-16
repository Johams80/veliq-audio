import { useEngineStore } from '../../state/engine.store';
import { getLibraryIndex, useLibraryStore } from '../../state/library.store';
import { useUiStore } from '../../state/ui.store';
import { processingReasons, useBitPerfectMode } from '../../state/bitPerfect';
import { useFidelityStore } from '../../state/fidelity.store';
import { Artwork, FavoriteButton, PlaybackButtons, VolumeControl } from './PlaybackControls';
import { SeekBar } from './SeekBar';

/**
 * Persistent bottom player (every section): what's playing, favorite, transport,
 * seek, honest output-path badge, A/B and volume.
 */
export function PlayerBar() {
  const track = useEngineStore((s) => s.track);
  const status = useEngineStore((s) => s.status);
  const seek = useEngineStore((s) => s.seek);
  const error = useEngineStore((s) => s.error);
  const ab = useEngineStore((s) => s.ab);
  const setAb = useEngineStore((s) => s.setAb);
  const signalPath = useEngineStore((s) => s.signalPath);
  const currentKey = useLibraryStore((s) => (s.currentId ? getLibraryIndex(s.items).byId.get(s.currentId)?.key ?? null : null));
  const openNowPlaying = () => {
    useUiStore.getState().setTab('listen');
    useUiStore.getState().setSubTab('listen', 'nowPlaying');
  };

  // Honest output badge: browsers always mix through the OS; the native app reports what it really holds.
  const native = useEngineStore((s) => s.native);
  const rate = native ? native.streamRate || undefined : signalPath?.contextRate;
  const resampled = native ? native.converted : !!(signalPath?.sourceRate && rate && signalPath.sourceRate !== rate);
  const khz = rate ? ` · ${rate % 1000 === 0 ? rate / 1000 : (rate / 1000).toFixed(1)} kHz` : '';
  const badge = `${native ? (native.exclusiveHeld ? 'Exclusive' : 'Shared') : 'OS mixer'}${khz}${native?.deviceBits ? ` · ${native.deviceBits}-bit` : ''}`;
  const badgeTitle = native
    ? `${native.deviceName}: ${native.exclusiveHeld ? 'held exclusively, nothing else is mixed in' : 'shared with other apps through the OS mixer'}${
        native.converted
          ? `; converted ${native.sourceRate} Hz → ${native.streamRate} Hz because the device cannot run at the file’s rate`
          : native.upsampled
            ? `; ${native.engineRate} Hz file upsampled ${native.upsampleFactor}× to ${native.streamRate} Hz`
            : ''
      }.`
    : resampled
      ? `Browser resampled ${signalPath?.sourceRate} Hz → ${rate} Hz. Output goes through the OS mixer (no exclusive mode in browsers).`
      : 'Output goes through the operating system mixer. Exclusive / bit-perfect output needs the native app.';

  // Measured, not inferred: the native engine verifies every frame (see audio/engine/fidelity.ts).
  const fidelity = useFidelityStore((s) => s.fidelity);
  const dithered = useFidelityStore((s) => s.dithered);
  const reasons = useEngineStore((s) => (fidelity === 'processed' ? processingReasons(s, dithered).join('; ') : ''));
  const bitPerfect = useBitPerfectMode();
  const showFidelity = !!native && !!track && fidelity !== 'idle';
  const fidelityTitle =
    fidelity === 'bit-perfect'
      ? `Bit-perfect, verified: every sample reaches “${native?.deviceName ?? 'the device'}” exactly as decoded from the file.${
          bitPerfect.canRestore ? ' Click to restore your previous sound settings.' : ''
        }`
      : `Processed: ${reasons || 'the signal is being changed (a transition or the limiter)'}.${
          bitPerfect.canRestore
            ? ' Click to leave Bit-perfect mode and restore your previous sound settings.'
            : bitPerfect.on
              ? ''
              : ' Click for Bit-perfect mode (normalize, loudness, tone, EQ, crossfeed, convolution and upsampling off; click again to restore them).'
        }`;
  const fidelityClickable = bitPerfect.canRestore || !bitPerfect.on;

  return (
    <section className="player-bar" aria-label="Player">
      <div className="player-bar__now">
        <button type="button" className="player-bar__art" onClick={openNowPlaying} aria-label="Open Now Playing">
          <Artwork url={track?.artworkUrl ?? null} size={52} alt="" />
        </button>
        <div className="player-bar__text">
          <div className="player-bar__title" title={track?.fileName}>
            {track ? track.metadata.title ?? track.fileName.replace(/\.[^.]+$/, '') : status === 'loading' ? 'Loading…' : 'Nothing playing'}
          </div>
          <div className="player-bar__artist">{track ? track.metadata.artist ?? 'Unknown artist' : 'Import files or a folder to start'}</div>
        </div>
        <FavoriteButton trackKey={currentKey} />
      </div>

      <div className="player-bar__center">
        <PlaybackButtons />
        <SeekBar durationSec={track?.durationSec ?? 0} onSeek={seek} disabled={!track} showRemaining />
        {error && (
          <div className="console__error" role="alert">
            {error}
          </div>
        )}
      </div>

      <div className="player-bar__right">
        <span
          className={`path-badge${resampled ? ' is-warn' : ''}${native?.exclusiveHeld ? ' is-exclusive' : ''}`}
          title={badgeTitle}
        >
          <span className="led" /> {badge}
        </span>
        {showFidelity && (
          <button
            type="button"
            className={`fidelity-chip${fidelity === 'bit-perfect' ? ' is-perfect' : ''}`}
            title={fidelityTitle}
            aria-label={fidelityTitle}
            disabled={!fidelityClickable}
            onClick={() => void bitPerfect.toggle()}
          >
            <span className="led" aria-hidden="true" />
            {fidelity === 'bit-perfect' ? 'Bit-perfect' : 'Processed'}
          </button>
        )}
        <button
          type="button"
          className={`ab-chip${ab === 'raw' ? ' is-raw' : ''}`}
          disabled={bitPerfect.canRestore}
          onClick={() => setAb(ab === 'processed' ? 'raw' : 'processed')}
          aria-label={`Monitoring ${ab === 'processed' ? 'processed' : 'raw original'}; switch`}
          title="A/B: Processed ↔ Raw Original (latency-aligned)"
        >
          {ab === 'processed' ? 'B' : 'A'}
        </button>
        <VolumeControl />
      </div>
    </section>
  );
}
