// @vitest-environment jsdom
import { beforeEach, describe, expect, it } from 'vitest';
import { enterBitPerfect, isNeutralChain, leaveBitPerfect } from '../../src/state/bitPerfect';
import { useEngineStore } from '../../src/state/engine.store';
import { useFidelityStore } from '../../src/state/fidelity.store';

// Sound settings without the engine behind them: each action just records its change.
function stubActions() {
  const set = useEngineStore.setState;
  const get = useEngineStore.getState;
  set({
    setNormalize: (n) => set({ normalize: { ...get().normalize, ...n } }),
    setLoudness: (l) => set({ loudness: { ...get().loudness, ...l } }),
    setTone: (t) => set({ tone: { ...get().tone, ...t } }),
    setEqEnabled: (on) => set({ eq: { ...get().eq, enabled: on } }),
    setCrossfeed: (level) => set({ crossfeed: level }),
    setConvolution: (impulse, enabled, wet) => set({ convolution: { ...get().convolution, impulse, enabled, wet } }),
    setAb: (ab) => set({ ab }),
    setUpsample: async () => undefined,
  });
}

const listenerSettings = () => {
  const s = useEngineStore.getState();
  return { normalize: s.normalize.enabled, loudness: s.loudness.enabled, tone: s.tone, eq: s.eq.enabled, crossfeed: s.crossfeed };
};

describe('Bit-perfect mode', () => {
  beforeEach(() => {
    stubActions();
    useFidelityStore.setState({ saved: null });
    const s = useEngineStore.getState();
    useEngineStore.setState({
      normalize: { ...s.normalize, enabled: true },
      loudness: { ...s.loudness, enabled: true },
      tone: { bassDb: 2, trebleDb: -1, balance: 0 },
      eq: { ...s.eq, enabled: true, bands: [{ id: 1, kind: 'bell', freq: 100, gainDb: 3, q: 1, enabled: true }] },
      crossfeed: 2,
      ab: 'processed',
      native: null,
    });
  });

  it('switching off restores exactly what switching on turned off', async () => {
    const before = listenerSettings();
    await enterBitPerfect();
    expect(isNeutralChain(useEngineStore.getState())).toBe(true);
    await leaveBitPerfect();
    expect(listenerSettings()).toEqual(before);
    expect(useFidelityStore.getState().saved).toBeNull();
  });

  it('locks the chain while on: anything switched on is switched off again, and Off still restores the originals', async () => {
    const before = listenerSettings();
    await enterBitPerfect();
    // e.g. a device profile loading its EQ, or loudness coming back on
    useEngineStore.getState().setLoudness({ enabled: true });
    useEngineStore.getState().setEqEnabled(true);
    useEngineStore.getState().setCrossfeed(3);
    expect(isNeutralChain(useEngineStore.getState())).toBe(true);
    await enterBitPerfect(); // a second "on" must not overwrite the saved settings
    await leaveBitPerfect();
    expect(listenerSettings()).toEqual(before);
    // and once off, settings can be changed freely again
    useEngineStore.getState().setCrossfeed(1);
    expect(useEngineStore.getState().crossfeed).toBe(1);
  });
});
