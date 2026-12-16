# VELIQ

*VEL-ik* — **Hear Every Detail.**

Cross-platform hi-res audiophile player built for the cleanest possible playback. One React + TypeScript + Vite codebase for browsers (AudioWorklet + Web Workers), with a Tauri v2 native bridge and macOS CoreAudio device output. See `AGENTS.md` (architecture constitution) and `START_PROMPT.md` (phased plan).

## Scope (revised 2026-11-28)

VELIQ is a **pure playback path**. The restoration and enhancement tools from Phases 2–4 (De-clip, De-hum, De-click, spectral/voice/guitar de-noise, Spectral Repair, Music Rebalance, Loudness Maximizer) were removed because none of them makes a well-mastered file sound cleaner. They are preserved in git history (commit `7d26df3`).

Signal path: **source → sample-rate conversion when required or enabled → volume → tone → EQ and crossfeed → clean normalize gain → true-peak limiter**.

- Studio’s **Source Direct** preset selects Original, turns off loudness compensation and normalization-gain matching, and disables optional native upsampling. It keeps the current volume. The app reports the known route properties. Device sample identity requires a digital capture.
- Normalize measures BS.1770 loudness and 4× oversampled true peak per track and never boosts past the song's own headroom, so normalization uses gain alone. The Processed route’s limiter still catches peaks from optional DSP.
- macOS can request the file’s sample rate, exclusive access and a custom buffer. In a browser, the AudioContext rate is observable and the hardware rate is unknown.

## Features

- Opens on a simple **Now Playing** screen (cover art, tags, quality line, play controls, volume)
- Open files or whole folders (recursive, natural sort, non-audio skipped), or drop them anywhere
- Imported songs and queue order are saved locally. The desktop app and browser each keep their own library.
- Machined metal knobs in Brushed Silver, Champagne Gold or Titanium (Settings → Appearance)
- Real PCM playback in an AudioWorklet engine (sample-accurate seek, A-B loop, click-free pause, seek, track ends and skips)
- Latency-compensated A/B with optional matching of normalization gain. Original bypasses peak protection.
- Sound processing suite: parametric EQ, AutoEq headphone correction, imported Equalizer APO style headphone/speaker/room correction filters, mono/stereo WAV FIR convolution, headphone crossfeed, tone and balance, loudness compensation, normalization, and true-peak protection.
- `<HardwareKnob />` and `<HardwareMeter />`: peak/RMS LED bars with peak-hold and clip LEDs, analog VU needle, limiter gain-reduction readout
- **Analyze** tab: log-frequency spectrogram, waveform, signal path
- Container metadata (WAV, AIFF, FLAC, MP3, Ogg, MP4/M4A, DSF/DFF), CUE sheets (album images split into sample-exact, gapless tracks), BS.1770-4 loudness, LRA, true peak and crest factor, computed in a worker
- Real-time health diagnostics (Settings → System): audio-thread load, overruns, stalls, dropouts, event timeline
- Output device selection (`setSinkId`), output buffer request, route auto-switching profiles, and a truthful capability registry (`src/audio/capabilities.ts`)

## Setup

Requires Node ≥ 20.19.

```bash
npm install        # first time: resolves versions and writes package-lock.json
# afterwards / CI:
npm ci
```

> **Native binaries:** `node_modules` contains platform-specific binaries (esbuild, rollup). Always install on the machine that runs the commands. Don't copy `node_modules` between macOS and Linux.

## Scripts

Run `./scripts/native-build.sh` to launch the desktop app. Closing the VELIQ window stops the launcher and its development server.

| Command | Purpose |
|---|---|
| `npm run dev` | Vite dev server with COOP/COEP headers (enables SharedArrayBuffer telemetry) |
| `npm run lint` | ESLint (flat config; forbids `<aside>`) |
| `npm run typecheck` | `tsc --noEmit` for the app, tests and the Vite configs |
| `npm run test` | Vitest: DSP math, engine core, capabilities, routing, metadata, components, shell smoke tests |
| `npm run build` | Production build to `dist/` |
| `npm run verify` | All four quality gates in sequence |

## Deployment note

SharedArrayBuffer telemetry needs cross-origin isolation. `public/_headers` sets COOP/COEP for Netlify- or Cloudflare-style hosts. Without these headers VELIQ still works: it uses MessagePort meters and an AnalyserNode spectrogram, and the Diagnostics tab reports this.

## Layout

```
src/config/        brand, app config (screen modes, meter calibration, DSP defaults, route profiles), theme + contrast guard
src/audio/dsp/     pure DSP (FFT, windows, spectrum analyser, tone, true-peak detector/limiter, loudness, delay)
src/audio/engine/  EngineCore (pure, unit-tested), adapter interface, WebAudioWasmAdapter, latency registry
src/audio/worklets engine AudioWorkletProcessor (thin wrapper over EngineCore)
src/audio/workers  offline analysis worker
src/audio/telemetry SPSC ring buffers, meter ballistics/models, rAF telemetry hub
src/audio/io       container metadata parser, decode
src/audio/routing  device enumeration, setSinkId, route heuristics, auto-switch decisions
src/components/    hardware controls, canvases, shell (tabs, stage), transport
src/views/         Player, Rack, Library, Engine & Settings
src/state/         Zustand stores (UI / engine / library kept separate)
tests/             Vitest suites
```
