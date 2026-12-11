# VELIQ — Agent Engineering & Architecture Constitution

> **How to use this file:** This document defines permanent architectural invariants and quality gates for **VELIQ** (*VEL-ik* — *Hear Every Detail.*). Execute phased feature milestones strictly one phase at a time as specified in `START_PROMPT.md`.

> **Scope revision (2026-11-28) — overrides older sections where they conflict.** The objective is the **cleanest possible, hi-resolution playback**. VELIQ is now a pure playback path: source → volume → tone (bit-exact bypass when flat) → clean normalize gain (never boosts past a track's own true-peak headroom) → true-peak limiter (safety net only). The restoration and enhancement suite from Phases 2–4 (De-clip, De-hum, De-click, spectral/voice/guitar de-noise, Spectral Repair, Music Rebalance, Loudness Maximizer) was removed and is preserved in git commit `7d26df3`. Do not reintroduce processing that alters a well-mastered signal. Phase 5 (native bit-perfect output, sample-rate switching, exclusive mode, large buffers) is the next priority.

## 1. System Scope & Configurability

* **Target Platforms:** Single React + TypeScript + Vite UI/DSP codebase running standalone in **Web Browsers** (`AudioWorklet` + WASM + Web Workers) and natively across **Desktop (macOS/Windows/Linux)** and **Mobile (iOS/Android)** via a **Tauri v2** native bridge.

* **Zero Hardcoded Branding or Tokens:** Centralize all brand strings, logos, versioned app settings, screen-mode rules, and theme tokens in `src/config/brand.ts` and `src/config/app.config.ts`. UI components must reference CSS custom properties (`--bg-base`, `--bg-elevated`, `--accent-primary`, `--accent-secondary`) so the custom color picker works globally while preserving contrast.

## 2. Non-Negotiable Architecture Rules

1. **Strict Honesty Rule (Zero Fake DSP or Hardware Claims):**

   * Every DSP control must alter actual PCM buffers (`Float32Array` / `Float64Array`). Never create dummy knobs, simulated meters, or fake exclusive-mode toggles.

   * All DSP modules and output routing features must register their exact runtime capability in `src/audio/capabilities.ts` (`REALTIME_JS`, `REALTIME_WASM`, `OFFLINE_RENDER`, `NATIVE_EXCLUSIVE`, `BEST_EFFORT_BROWSER`, `BETA_DSP`, or `UNSUPPORTED_ON_PLATFORM`) and display honest signal-path telemetry (e.g., OS mixer resampling vs. direct exclusive output).

2. **Thread & Render Isolation:**

   * **Real-Time DSP (`De-hum`, `De-clip`, `Spectral/Voice/Guitar De-noise`, `Maximizer`, `True-Peak Limiter`):** Runs inside `AudioWorklet` / WASM or native Rust audio threads—never on the main UI thread.

   * **Offline / Lookahead DSP (`De-click`, `Mouth De-click`, `Spectral Repair`, `Music Rebalance`):** Runs asynchronously in Web Workers / native background threads with non-destructive buffer caching.

   * **60–120fps Visuals:** VU meters, peak meters, gain-reduction meters, waveforms, playheads, and logarithmic spectrograms draw on `<canvas>` via `requestAnimationFrame` reading directly from shared PCM/telemetry buffers—never via React `useState` updates.

   * **State Separation:** Keep UI state decoupled from live audio-engine state (e.g., separate Zustand stores/slices).

3. **Navigation & Screen Mode Invariants:**

   * **Zero Sidebars or Drawers:** Use top-level tabs (`Listen`, `Sound`, `Studio`, `Settings`) and contextual sub-tabs exclusively across all desktop, tablet, and mobile viewports.

   * **Three Screen Modes Only:** `default` (sized proportionally to current device resolution with locked/non-adjustable dimensions), `fullscreen`, and `mini` (a fixed small transport-only stage from `APP_CONFIG.screen.mini`; the native window shrinks to it and stays on top, browsers show it inside the page).

4. **Tactile Hardware Controls (`src/components/hardware/`):**

   * **`<HardwareKnob />`:** Required for continuous parameters. Must support `PointerEvent` capture, `touch-action: none`, vertical drag, mouse-wheel step, `Shift + drag` 10x fine-tune, double-click/tap reset to default, and full keyboard/ARIA `role="slider"` accessibility.

   * **`<HardwareMeter />`:** Required for master L/R output and DSP/dynamics gain-reduction (`GR`) readouts. Must render real PCM peak/RMS levels (with peak-hold and clip LEDs) plus a switchable **Analog VU Needle Mode** (300ms integration ballistics calibrated to `-18 dBFS = 0 VU`).

5. **Output Route Auto-Switching:**

   * Support automatic route-change detection and profile switching across `HDMI Exclusive`, `Headphone`, and `Bluetooth` endpoints, truthfully surfacing browser (`setSinkId` / `devicechange`) vs. native OS limitations.

## 3. DSP Mathematical & Signal-Chain Invariants

* **STFT Unity Gain:** Any overlap-add STFT processor bypassed or set to `0%` reduction must reconstruct the input signal within `-90 dB` tolerance.

* **Latency-Compensated A/B Bypass:** Toggling *Processed* vs. *Raw Original* must delay-align buffers (including STFT frames and lookahead buffers from the Maximizer and True-Peak Limiter) using the configurable crossfade in `app.config.ts` so there are zero timing shifts or phase clicks.

* **Distinct Maximizer vs. True-Peak Limiter Roles:**
  * **Loudness Maximizer (`src/audio/dsp/maximizer.ts`):** Shapes perceived loudness and dynamic density prior to final limiting with threshold/boost, release/character, ceiling, and live `<HardwareMeter />` gain-reduction (`GR`) telemetry.
  * **True-Peak Limiter (`src/audio/dsp/truePeakLimiter.ts`):** Final brickwall safety stage at the end of the real-time chain using 4x oversampled true-peak detection (ITU-R BS.1770-style), lookahead, and a configurable ceiling (default `-1.0 dBTP`) to prevent digital and inter-sample overs (`> 0 dBFS`).

## 4. Phased Execution & Verification Gates

* **One Phase Per Turn:** Complete only the active phase requested by the user, then stop.

* **Mandatory Quality Gates:** Before concluding any phase, all four commands must pass with zero errors:

  * `npm run lint`

  * `npm run typecheck`

  * `npm run test` (Vitest unit, DSP math, and viewport/mode smoke tests)

  * `npm run build`