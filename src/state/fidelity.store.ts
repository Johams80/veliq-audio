import { create } from 'zustand';
import type { CrossfeedLevel } from '../audio/dsp/crossfeed';
import type { AbMode } from '../audio/engine/protocol';
import type { Fidelity } from '../audio/engine/fidelity';
import { loadPersisted, savePersisted } from './persist';

/** The sound settings Bit-perfect mode turns off, saved so one more click brings them back. */
export interface SavedChain {
  normalize: boolean;
  loudness: boolean;
  tone: { bassDb: number; trebleDb: number; balance: number };
  eq: boolean;
  crossfeed: CrossfeedLevel;
  convolution: boolean;
  upsample: boolean;
  ab: AbMode;
}

const KEY = 'bitPerfect.v1';

interface FidelityState {
  /** Measured by the native engine (see audio/engine/fidelity.ts). */
  fidelity: Fidelity;
  /** The output stage is requantizing with TPDF dither right now. */
  dithered: boolean;
  /** Settings to restore when leaving Bit-perfect mode. */
  saved: SavedChain | null;
}

export const useFidelityStore = create<FidelityState>()(() => ({
  fidelity: 'idle',
  dithered: false,
  saved: loadPersisted<{ saved: SavedChain | null }>(KEY, { saved: null }).saved,
}));

export function setSavedChain(saved: SavedChain | null): void {
  savePersisted(KEY, { saved });
  useFidelityStore.setState({ saved });
}
