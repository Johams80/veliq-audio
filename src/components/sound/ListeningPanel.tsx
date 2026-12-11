import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { AUTOEQ_RAW, parametricUrl, parseAutoEqIndex, parseParametricEq, type AutoEqEntry } from '../../audio/dsp/autoEq';
import { CROSSFEED_LEVELS } from '../../audio/dsp/crossfeed';
import { loadPersisted, savePersisted } from '../../state/persist';
import { useEngineStore } from '../../state/engine.store';
import { useUiStore } from '../../state/ui.store';
import { OnOff } from '../controls/OnOff';
import { PresetSelector } from '../hardware/PresetSelector';

const REF_OPTIONS = [
  { value: 75, label: '75 phon', hint: 'You usually listen fairly quietly' },
  { value: 80, label: '80 phon', hint: 'Typical: 0 dB on the knob is a loud, full listening level' },
  { value: 85, label: '85 phon', hint: 'Your full-volume level is very loud (studio reference)' },
];
const INDEX_KEY = 'autoeq.index.v2';
const LEGACY_INDEX_KEY = 'autoeq.index.v1';
const WEEK = 7 * 24 * 3600 * 1000;

export function ListeningPanel() {
  return (
    <div className="listening">
      <HeadphoneCorrection />
      <div className="listening__col">
        <CrossfeedCard />
        <LoudnessCard />
        <ProfilesCard />
      </div>
    </div>
  );
}

function HeadphoneCorrection() {
  const applyCorrection = useEngineStore((s) => s.applyCorrection);
  const eq = useEngineStore((s) => s.eq);
  const [index, setIndex] = useState<AutoEqEntry[] | null>(() => {
    const c = loadPersisted<{ at: number; entries: AutoEqEntry[] } | null>(INDEX_KEY, null);
    return c && Date.now() - c.at < WEEK ? c.entries : null;
  });
  const [query, setQuery] = useState('');
  const [status, setStatus] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const fileRef = useRef<HTMLInputElement>(null);

  const loadIndex = useCallback(async () => {
    setBusy(true);
    setStatus('Downloading the AutoEq headphone list…');
    try {
      const r = await fetch(`${AUTOEQ_RAW}/INDEX.md`);
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      const entries = parseAutoEqIndex(await r.text());
      if (entries.length === 0) throw new Error('the list was empty or in an unexpected format');
      savePersisted(INDEX_KEY, { at: Date.now(), entries });
      setIndex(entries);
      setStatus(`${entries.length.toLocaleString()} headphones available.`);
    } catch (e) {
      setStatus(`Could not download the list (${e instanceof Error ? e.message : String(e)}). Check the internet connection, or import a ParametricEQ.txt from autoeq.app.`);
    } finally {
      setBusy(false);
    }
  }, []);

  const refreshLegacyIndex = useRef(false);
  useEffect(() => {
    // A cached v1 entry may already have a truncated path. Fetch the source list again.
    if (!index && !refreshLegacyIndex.current && loadPersisted(LEGACY_INDEX_KEY, null)) {
      refreshLegacyIndex.current = true;
      void loadIndex();
    }
  }, [index, loadIndex]);

  const pick = async (e: AutoEqEntry) => {
    setBusy(true);
    setStatus(`Loading ${e.name}…`);
    try {
      const r = await fetch(parametricUrl(e));
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      const { bands, preampDb } = parseParametricEq(await r.text());
      if (!bands.length) throw new Error('no filters in the file');
      applyCorrection(`${e.name} (${e.source})`, bands, preampDb);
      setStatus(`${e.name} loaded: ${bands.length} bands, pre-amp ${preampDb.toFixed(1)} dB. Fine-tune it in Equalizer.`);
    } catch (err) {
      setStatus(`Could not load ${e.name} (${err instanceof Error ? err.message : String(err)}).`);
    } finally {
      setBusy(false);
    }
  };

  const importFile = async (f: File) => {
    const { bands, preampDb } = parseParametricEq(await f.text());
    if (!bands.length) return setStatus('That file has no parametric EQ filters (expected lines like “Filter 1: ON PK Fc 105 Hz Gain 6 dB Q 0.7”).');
    const name = f.name.replace(/\s*ParametricEQ\.txt$/i, '').replace(/\.txt$/i, '');
    applyCorrection(name, bands, preampDb);
    setStatus(`${name} imported: ${bands.length} bands, pre-amp ${preampDb.toFixed(1)} dB.`);
  };

  const results = useMemo(() => {
    if (!index) return [];
    const words = query.toLowerCase().split(/\s+/).filter(Boolean);
    if (!words.length) return [];
    return index.filter((e) => words.every((w) => e.name.toLowerCase().includes(w))).slice(0, 60);
  }, [index, query]);

  return (
    <section className="card listening__corr">
      <header className="card__head">
        <span className="eyebrow">Headphone correction</span>
        <span className="spacer" />
        <button type="button" className="btn btn--small" onClick={() => fileRef.current?.click()}>
          Import ParametricEQ.txt
        </button>
        <input ref={fileRef} type="file" accept=".txt,text/plain" hidden onChange={(e) => e.target.files?.[0] && void importFile(e.target.files[0])} />
      </header>
      <p className="muted small">
        Pick your headphones: VELIQ loads a parametric EQ, computed by AutoEq from published measurements, that brings them toward a neutral (Harman) target. It goes into the
        Equalizer, where you can adjust it. Results depend on fit and on your unit; treat it as a starting point.
      </p>
      {eq.preset?.startsWith('autoeq:') && <p className="small">Active: {eq.presetName}</p>}
      {index ? (
        <>
          <input className="listening__search" placeholder="Search headphones, e.g. HD 650, Sony WH-1000XM4, AirPods Pro" value={query} onChange={(e) => setQuery(e.target.value)} aria-label="Search headphones" />
          <ul className="listening__results">
            {results.map((e) => (
              <li key={e.path}>
                <button type="button" disabled={busy} onClick={() => void pick(e)}>
                  <span>{e.name}</span>
                  <span className="muted small">{e.source}</span>
                </button>
              </li>
            ))}
            {query && results.length === 0 && <li className="muted small">No match. Try fewer words.</li>}
          </ul>
        </>
      ) : (
        <button type="button" className="btn" disabled={busy} onClick={() => void loadIndex()}>
          Download the headphone list
        </button>
      )}
      {status && <p className="small muted">{status}</p>}
      <p className="small muted">Data: AutoEq by Jaakko Pasanen (MIT licence), downloaded from GitHub when you search; nothing is sent about you.</p>
    </section>
  );
}

function CrossfeedCard() {
  const crossfeed = useEngineStore((s) => s.crossfeed);
  const setCrossfeed = useEngineStore((s) => s.setCrossfeed);
  return (
    <section className="card">
      <header className="card__head">
        <span className="eyebrow">Crossfeed</span>
      </header>
      <PresetSelector label="Crossfeed" value={crossfeed} options={CROSSFEED_LEVELS} onChange={setCrossfeed} />
      <p className="muted small">
        On headphones, sounds panned to one side reach only one ear, which speakers never do. Crossfeed lets each ear hear a little of the other channel, low-passed and slightly
        delayed, as from speakers (Bauer/bs2b design). Easier on long sessions with older stereo mixes. Off passes the signal untouched.
      </p>
    </section>
  );
}

function LoudnessCard() {
  const loudness = useEngineStore((s) => s.loudness);
  const setLoudness = useEngineStore((s) => s.setLoudness);
  const volumeDb = useEngineStore((s) => s.volumeDb);
  return (
    <section className="card">
      <header className="card__head">
        <span className="eyebrow">Loudness compensation</span>
        <span className="spacer" />
        <OnOff label="Loudness compensation" value={loudness.enabled} onChange={(v) => setLoudness({ enabled: v })} />
      </header>
      <div className="listening__row">
        <span className="muted small">0 dB on the knob ≈</span>
        <PresetSelector label="Reference level" value={loudness.refPhon} options={REF_OPTIONS} onChange={(v) => setLoudness({ refPhon: v })} disabled={!loudness.enabled} />
      </div>
      <p className="mono small">
        {loudness.enabled
          ? volumeDb >= -0.5
            ? 'At the reference level: nothing added.'
            : `Volume ${volumeDb.toFixed(1)} dB → bass +${loudness.bassDb.toFixed(1)} dB, treble +${loudness.trebleDb.toFixed(1)} dB`
          : 'Off.'}
      </p>
      <p className="muted small">
        As you turn down, your ears lose bass (and a little of the extreme treble) faster than midrange: the ISO 226 equal-loudness contours. This adds back exactly what is lost at
        the current volume, so music keeps its balance when quiet. The boost is made with the volume, not added to the samples, so it never causes clipping.
      </p>
    </section>
  );
}

function ProfilesCard() {
  const perDevice = useEngineStore((s) => s.perDevice);
  const setPerDevice = useEngineStore((s) => s.setPerDevice);
  const profiles = useEngineStore((s) => s.profiles);
  const deviceKey = useEngineStore((s) => s.deviceKey);
  const forget = useEngineStore((s) => s.forgetProfile);
  const setSub = useUiStore((s) => s.setSubTab);
  return (
    <section className="card">
      <header className="card__head">
        <span className="eyebrow">Per-device profiles</span>
        <span className="spacer" />
        <OnOff label="Remember per device" value={perDevice} onChange={setPerDevice} />
      </header>
      <p className="muted small">EQ and crossfeed are remembered for each output and switch automatically, e.g. correction and crossfeed on headphones, flat on speakers.</p>
      <ul className="listening__profiles">
        {Object.entries(profiles).map(([k, p]) => (
          <li key={k} className={k === deviceKey ? 'is-current' : undefined}>
            <span>
              {k}
              {k === deviceKey && <span className="muted small"> · playing</span>}
            </span>
            <span className="muted small">
              {p.eq.enabled && p.eq.bands.length ? p.eq.presetName ?? `${p.eq.bands.length} bands` : 'EQ flat'} · crossfeed {CROSSFEED_LEVELS[p.crossfeed]?.label.toLowerCase()}
            </span>
            <button type="button" className="btn btn--small" onClick={() => forget(k)} title="Forget this device's settings">
              Forget
            </button>
          </li>
        ))}
        {Object.keys(profiles).length === 0 && <li className="muted small">No profiles yet: they are saved as you adjust the EQ on each output.</li>}
      </ul>
      <button type="button" className="btn btn--small" onClick={() => setSub('sound', 'eq')}>
        Open Equalizer
      </button>
    </section>
  );
}
