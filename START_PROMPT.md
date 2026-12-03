# VELIQ — Master Build Plan & Phased Execution Prompt

Read `AGENTS.md` first. Work in the **current repository**, building a real, modular, production-oriented codebase—not a static mockup or placeholder UI.

> **Execution Rule:** Execute **ONLY ONE PHASE per session/turn** as instructed by the user. Never skip ahead, never stub DSP math with fake sliders, and pass all verification scripts (`npm run lint`, `npm run typecheck`, `npm run test`, `npm run build`) before concluding any phase.

> **Scope revision (2026-11-28) — overrides older sections where they conflict.** The objective is the **cleanest possible, hi-resolution playback**. VELIQ is now a pure playback path: source → volume → tone (bit-exact bypass when flat) → clean normalize gain (never boosts past a track's own true-peak headroom) → true-peak limiter (safety net only). The restoration and enhancement suite from Phases 2–4 (De-clip, De-hum, De-click, spectral/voice/guitar de-noise, Spectral Repair, Music Rebalance, Loudness Maximizer) was removed and is preserved in git commit `7d26df3`. Do not reintroduce processing that alters a well-mastered signal. Phase 5 (native bit-perfect output, sample-rate switching, exclusive mode, large buffers) is the next priority.

## Context & System Vision

* **Brand:** **VELIQ** (pronounced *VEL-ik*) | **Tagline:** *Hear Every Detail.*

* **Core Objective:** Cross-platform audiophile player paired with a proprietary, embedded spectral restoration and mastering-grade dynamics suite inspired by iZotope RX, engineered to deliver the cleanest, most detailed sound output possible across **Web Browser**, **Desktop (macOS/Windows/Linux)**, and **Mobile (iOS/Android)**.

* **Tech Foundation:** React + TypeScript + Vite UI layer with a clean native/WASM bridge ready for **Tauri v2** (native desktop & mobile Rust/Swift/Kotlin audio hooks) while running standalone in web browsers via `AudioWorklet` + WebAssembly + Web Workers.

## Phase 0: Architecture Audit (Start Here — Stop & Wait for Approval)

**Goal:** Inspect the repository and lock down the technical blueprint before writing implementation code.

1. Inspect existing files, dependencies, and configuration in the current repository.

2. Propose the exact directory structure, package choices, state management layout (e.g., Zustand separating UI state from audio engine state), and build/test tooling.

3. Detail the **DSP Execution Split**: Real-Time Stream Nodes (`AudioWorklet` / WASM) vs. Offline/Lookahead Buffer Processors (`Web Workers` / WASM / Tauri Rust threads), including chain ordering through the **Loudness Maximizer** and final **True-Peak Limiter**.

4. Detail the **Two-Mode Screen Lock** (`default` proportionally sized to device resolution and locked/non-adjustable vs. `fullscreen`) and **Output Route Auto-Switching** (`HDMI Exclusive`, `Headphone`, `Bluetooth`) across Desktop, Mobile, and Web.

5. List every OS/browser hardware limitation that will be surfaced truthfully in `src/audio/capabilities.ts`.

6. **STOP after presenting the audit and wait for explicit confirmation before executing Phase 1.**

## Phase 1: Core Shell, Hardware Controls, Audio Player & Diagnostics

**Goal:** Build a rock-solid, tested vertical slice with real PCM playback, tactile studio hardware controls, spectrogram visualization, final safety limiting, and truthful platform diagnostics.

1. **Centralized Config (`src/config/brand.ts`, `src/config/app.config.ts`):**

   * Brand strings, logos, versioned app config, screen-mode sizing rules, A/B crossfade duration, and CSS custom property tokens (`#0A0B0E` obsidian base, `#12151C` elevated surface, `#00E5FF` Electric Cyan primary accent, `#8B5CF6` Deep Violet secondary accent).

2. **Navigation & Two-Mode Screen Lock:**

   * Top-level tabs (`Listen`, `Sound`, `Studio`, `Settings`) and contextual sub-tabs across all viewports. **Zero sidebars or drawers.**

   * Two screen modes only: `default` (sized proportionally to current device resolution with locked/non-adjustable dimensions) and `fullscreen`.

3. **Tactile Hardware Components (`src/components/hardware/`):**

   * `<HardwareKnob />`: SVG/Canvas machined metallic bezel, luminous Cyan/Violet value arc, center detent notch, live numeric readout, `PointerEvent` capture with `touch-action: none`, vertical drag, mouse-wheel step, `Shift + drag` 10x fine-tune, double-click/tap reset, and full ARIA `role="slider"` keyboard support.

   * `<HardwareMeter />`: `<canvas>`-rendered stereo L/R peak + RMS LED bar meter (with peak-hold and clip LEDs) plus switchable **Classic Analog VU Needle Mode** (300ms integration ballistics calibrated to `-18 dBFS = 0 VU`), driven at display refresh rate directly from real PCM buffers outside React state.

4. **Core Audiophile Player, True-Peak Limiter & Visualizer:**

   * Drag-and-drop / file picker for WAV, FLAC, MP3, OGG, and AAC/M4A.

   * Metadata & loudness parser (title, artist, album, sample rate, bit depth, channels, ITU-R BS.1770 / crest-factor LUFS & dynamic range readout).

   * **True-Peak Limiter (`src/audio/dsp/truePeakLimiter.ts`):** Real-time 4x oversampled true-peak brickwall safety limiter at the end of the output chain with a selectable ceiling (presets `-1.0` / `-0.3` / `-0.1 dBTP`, default `-1.0 dBTP`), lookahead latency registered in `latency.ts`, and gain-reduction metering.

   * Real-time **Waveform + High-Resolution Logarithmic Spectrogram** `<canvas>` with latency-compensated A/B bypass toggle (*Processed* vs. *Raw Original*).

   * Transport controls (Play/Pause, precision seek bar, A-B loop markers, `<HardwareKnob />` master volume, and True-Peak Limiter enable/ceiling presets).

5. **Settings, Routing & Truthful Capability Registry (`src/audio/capabilities.ts`):**

   * Custom theme color picker (with contrast safeguard and reset to Cyan/Violet defaults), screen-mode toggle (`default` vs. `fullscreen`), FFT window size selector (`1024` / `2048` / `4096` / `8192`), output device selector (`setSinkId` where supported), and route auto-switching (`HDMI Exclusive`, `Headphone`, `Bluetooth`) with honest capability badges (`REALTIME_JS`, `REALTIME_WASM`, `OFFLINE_RENDER`, `NATIVE_EXCLUSIVE`, `BEST_EFFORT_BROWSER`, `BETA_DSP`, `UNSUPPORTED_ON_PLATFORM`).

6. **Verification:** Configure `lint`, `typecheck`, `build`, and `test` (Vitest) scripts with smoke tests verifying no-sidebar rendering across desktop/mobile viewports, two-mode screen state enforcement, True-Peak Limiter ceiling enforcement against inter-sample overs, and truthful capability reporting.

## Phase 2: Cleanup, Hum Restoration & Loudness Maximizer + STFT Core

**Goal:** Implement the shared overlap-add STFT engine, the initial restoration modules, and the dedicated Loudness Maximizer with real-time gain-reduction metering and math verification tests.

1. **Shared Overlap-Add STFT Engine (`src/audio/dsp/stft.ts`):**

   * Configurable window sizes (`1024`–`8192`) with Hann/Blackman-Harris windowing and verified unity-gain round-trip reconstruction (`< -90 dB` error when bypassed/0% reduction).

2. **De-hum (`src/audio/dsp/deHum.ts` — Real-Time `AudioWorklet`):**

   * Cascaded high-Q biquad notch filters targeting 50Hz/60Hz fundamentals + selectable harmonics (up to 10th) with adaptive frequency tracking and real-time attenuation meter.

3. **De-clip (`src/audio/dsp/deClip.ts` — Real-Time / Offline):**

   * Threshold detection paired with cubic spline / autoregressive waveform interpolation to reconstruct flattened peaks, automatic makeup-gain staging, and gain-reduction metering.

4. **De-click & Mouth De-click (`src/audio/dsp/deClick.ts` — Offline / Lookahead Worker):**

   * Short-window transient detection using linear prediction error (LPC residual) to isolate impulses (`< 10ms`) and wet mouth clicks (`2–5 kHz` bursts), interpolating across damaged samples.

5. **Loudness Maximizer (`src/audio/dsp/maximizer.ts` — Real-Time `AudioWorklet`):**

   * Dedicated mastering/dynamics stage placed ahead of the final True-Peak Limiter, featuring `<HardwareKnob />` controls for **Threshold / Boost**, **Release / Character**, and **Ceiling**, paired with a live `<HardwareMeter />` showing real-time gain reduction (`GR` in dB) and integrated/short-term loudness shift.

6. **Verification:** Add Vitest DSP math tests proving STFT unity-gain reconstruction, De-hum notch attenuation at target harmonics, De-clip peak restoration, De-click impulse suppression, and Maximizer gain reduction / loudness boost while downstream True-Peak Limiter holds ceiling.

## Phase 3: Spectral De-noise & Instrument/Voice Restoration Modules

**Goal:** Build the spectral noise-reduction suite inside `Restoration Rack` with noise-print learning and real-time gain-reduction telemetry.

1. **Spectral De-noise (`src/audio/dsp/spectralDenoise.ts` — Real-Time STFT):**

   * Noise-profile capture ("Learn Noise Print" from user-selected noise floor), spectral gating / Wiener filtering, smoothing/musical-noise suppression `<HardwareKnob />` controls, and live `<HardwareMeter />` attenuation display.

2. **Voice De-noise (`src/audio/dsp/voiceDenoise.ts` — Real-Time STFT):**

   * Adaptive speech-presence probability estimator tuned for dialogue/vocal formants with low-latency spectral suppression.

3. **Guitar De-noise (`src/audio/dsp/guitarDenoise.ts` — Real-Time / Lookahead):**

   * Targeted transient + harmonic detector tuned for string squeaks (`2.5–6 kHz` sliding chirps), pick transients, and amp hum/buzz.

4. **Verification:** Add Vitest signal-to-noise ratio (SNR) improvement tests verifying measurable noise-floor reduction while preserving harmonic fundamentals.

## Phase 4: Interactive Spectral Repair & Music Rebalance (Stem Separation)

**Goal:** Implement the advanced offline spectral matrix editor and 4-stem source separation engine.

1. **Spectral Repair (`src/audio/dsp/spectralRepair.ts` — Offline Worker):**

   * Interactive time-frequency selection box on the logarithmic spectrogram canvas allowing users to attenuate, replace, or interpolate harmonics/partials from surrounding clean frames, with non-destructive undo/redo history.

2. **Music Rebalance (`src/audio/dsp/musicRebalance.ts` — Offline Worker):**

   * Multi-band Harmonic-Percussive Source Separation (HPSS) + mid/side and spectral-masking separator controlling **Vocals, Bass, Percussion, and Other** via four `<HardwareKnob />` stem level controls, architected with a clean adapter interface to plug in an ONNX/WASM ML stem-separation model.

3. **Verification:** Add Vitest tests verifying spectral region interpolation and stem separation energy conservation/isolation.

## Phase 5: Tauri v2 Native Bridge & Hardware Exclusive Audio Integration

**Goal:** Wire up the cross-platform Tauri v2 desktop & mobile shell so native builds unlock true hardware audio APIs while keeping the standalone web build 100% functional.

1. **Unified `AudioEngineAdapter` Interface:**

   * Seamlessly switch between `WebAudioWasmAdapter` (browser) and `TauriNativeAdapter` (Windows WASAPI, macOS/iOS CoreAudio, Linux ALSA, Android AAudio).

2. **Native Window Lock & Route Listeners:**

   * Connect desktop Tauri window sizing/resizability lock for `default` vs. `fullscreen` mode.

   * Connect native OS audio route-change listeners for automatic `HDMI Exclusive`, `Headphone`, and `Bluetooth` profile switching and update `src/audio/capabilities.ts` badges dynamically.

3. **Verification:** End-to-end smoke and integration tests across web and native bridge mocks, confirming all `lint`, `typecheck`, `test`, and `build` gates pass cleanly.