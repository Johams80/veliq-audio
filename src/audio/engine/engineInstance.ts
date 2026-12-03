import type { AudioEngineAdapter } from './AudioEngineAdapter';
import { WebAudioWasmAdapter } from './WebAudioWasmAdapter';
import { TauriNativeAdapter } from './TauriNativeAdapter';

let instance: AudioEngineAdapter | null = null;

/** Lazily creates the engine (AudioContext creation must follow a user gesture). */
export function getEngine(): AudioEngineAdapter {
  if (!instance) {
    // Inside the VELIQ native app the Rust engine plays; in a browser, the Web Audio engine.
    instance = TauriNativeAdapter.isAvailable() ? new TauriNativeAdapter() : new WebAudioWasmAdapter();
  }
  return instance;
}

export function peekEngine(): AudioEngineAdapter | null {
  return instance;
}

/** Test hook. */
export function setEngineForTests(engine: AudioEngineAdapter | null): void {
  instance = engine;
}
