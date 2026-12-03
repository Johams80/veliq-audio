import { useState, useSyncExternalStore } from 'react';
import { diagnostics, type DiagSnapshot } from '../../audio/diagnostics/diagnostics';
import { DEV_SONGS_AVAILABLE, loadDevSongs } from '../../dev/devSongs';

const sub = (l: () => void) => diagnostics.subscribe(l);
const get = () => diagnostics.snapshot();

function verdict(s: DiagSnapshot): { text: string; tone: 'ok' | 'warn' | 'bad' } {
  if (s.dropouts > 0 || (s.browserUnderruns?.events ?? 0) > 0) return { text: 'Dropouts detected — audio was interrupted', tone: 'bad' };
  if (s.overruns > 0 || s.loadPeakPct > 70) return { text: 'Audio thread is close to its limit', tone: 'warn' };
  if (!s.clock) return { text: 'Waiting for the audio engine…', tone: 'warn' };
  return { text: 'Clean — no dropouts', tone: 'ok' };
}

/** Real-time health: audio-thread load, overruns, dropouts and an event timeline. Measures only. */
export function HealthPanel() {
  const s = useSyncExternalStore(sub, get);
  const [copied, setCopied] = useState(false);
  const [songs, setSongs] = useState<string | null>(null);
  const v = verdict(s);
  const t0 = s.since;
  const recent = s.events.slice(-40).reverse();

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(diagnostics.report());
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      setCopied(false);
    }
  };

  const loadSongs = async () => {
    setSongs('Loading…');
    try {
      const r = await loadDevSongs((d, n) => setSongs(`Loading ${d}/${n}…`));
      setSongs(!r.exists ? 'No songs-artifacts folder next to package.json yet.' : r.found === 0 ? 'songs-artifacts has no audio files yet.' : `Imported ${r.added} new · ${r.skipped} already in the library.`);
    } catch (e) {
      setSongs(`Failed: ${(e as Error).message}`);
    }
  };

  return (
    <section className="panel health" data-health={v.tone}>
      <h3>Real-time health</h3>
      <p className={`health__verdict health__verdict--${v.tone}`}>{v.text}</p>
      <table className="table table--compact mono small health__stats">
        <tbody>
          <tr>
            <td>Audio-thread load</td>
            <td data-k="load">
              {s.clock ? `${s.loadPct.toFixed(0)} % now · peak ${s.loadPeakPct.toFixed(0)} %` : '—'}
            </td>
          </tr>
          <tr>
            <td>Slowest render call</td>
            <td data-k="worst">{s.clock ? `${s.worstCallPct.toFixed(0)} % of a ${s.budgetMs.toFixed(2)} ms quantum` : '—'}</td>
          </tr>
          <tr>
            <td>Overruns</td>
            <td data-k="overruns">{s.overruns}</td>
          </tr>
          <tr>
            <td>Stalls (thread not run)</td>
            <td data-k="stalls">{s.stalls ? `${s.stalls} · longest ${Math.round(s.longestStallMs)} ms` : '0'}</td>
          </tr>
          <tr>
            <td>Slowest command</td>
            <td data-k="cmd">{s.slowestCommand ? `'${s.slowestCommand.type}' ${Math.round(s.slowestCommand.ms)} ms` : 'none ≥ 2 ms'}</td>
          </tr>
          <tr>
            <td>Dropouts</td>
            <td data-k="dropouts">
              {s.dropouts} ({Math.round(s.lostMs)} ms lost)
            </td>
          </tr>
          <tr>
            <td>Browser-reported underruns</td>
            <td data-k="underruns">{s.browserUnderruns ? `${s.browserUnderruns.events} (${Math.round(s.browserUnderruns.durationMs)} ms)` : 'not reported by this browser'}</td>
          </tr>
          <tr>
            <td>Main-thread long tasks</td>
            <td data-k="longtasks">{s.longTasks === null ? 'not observable in this browser' : `${s.longTasks} · longest ${Math.round(s.longestTaskMs)} ms`}</td>
          </tr>
          <tr>
            <td>Page</td>
            <td data-k="visibility">{s.visibility}</td>
          </tr>
        </tbody>
      </table>
      <div className="health__actions">
        <button type="button" className="btn btn--small" onClick={() => diagnostics.reset()}>
          Reset counters
        </button>
        <button type="button" className="btn btn--small" onClick={copy}>
          {copied ? 'Copied' : 'Copy report'}
        </button>
        {DEV_SONGS_AVAILABLE && (
          <button type="button" className="btn btn--small" onClick={loadSongs} data-action="dev-songs">
            Load test songs
          </button>
        )}
        {songs && <span className="small muted">{songs}</span>}
      </div>
      {s.dropoutMethod === 'native-callback' ? (
        <p className="small muted">
          Native engine: load is the slowest real-time callback as a share of the audio it had to produce. Dropout: a callback that ran past its buffer, so the device ran dry. Measures only —
          never changes the sound.
        </p>
      ) : (
        <p className="small muted">
          Load: time the worklet spends rendering ÷ real time [{s.clock === 'date' ? 'Date.now — 1 ms granular, averages exact' : 'performance.now'}]. Overrun: one render call took longer
          than its quantum (buffered, not always audible). Stall: no render call at all for that long (the OS or browser did not run the audio thread, or it was blocked). Dropout: the output clock fell ≥ 12 ms behind real time [{s.dropoutMethod}]. Measures only — never changes the sound.
        </p>
      )}
      <ol className="health__log mono small" aria-label="Diagnostics events">
        {recent.length === 0 && <li className="muted">No events yet.</li>}
        {recent.map((e, i) => (
          <li key={`${e.t}-${i}`} data-kind={e.kind}>
            <span className="muted">+{((e.t - t0) / 1000).toFixed(1)} s</span> <b>{e.kind}</b> {e.detail}
          </li>
        ))}
      </ol>
    </section>
  );
}
