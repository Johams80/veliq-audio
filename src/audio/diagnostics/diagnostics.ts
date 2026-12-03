/**
 * Real-time health diagnostics. Measures only, never changes the sound.
 *
 * What is measured, and how (so the numbers can be trusted for what they are):
 *  - Audio-thread load: the worklet times each `process()` call with
 *    `performance.now()` (or `Date.now()` where the worklet scope lacks it;
 *    then per-call values are 1 ms-granular and only the averages are exact).
 *    Load = time spent rendering / real time those quanta represent.
 *  - Overruns: render calls that took longer than one quantum (128 frames).
 *    A single overrun need not be audible (browsers buffer a few quanta), but
 *    clusters of them are what dropouts are made of.
 *  - Dropouts: the output clock (`getOutputTimestamp`, else `currentTime`)
 *    falling behind the wall clock. If the device ran dry, audio time stops
 *    advancing while real time goes on; the shortfall is counted as lost ms.
 *  - Browser-reported underruns: `AudioContext.playbackStats` where the
 *    browser exposes it (Chromium); otherwise "not reported".
 *  - Main-thread long tasks (> 50 ms): PerformanceObserver 'longtask' where
 *    supported. These do not stop the audio thread directly, but explain UI
 *    stalls and correlate with CPU pressure.
 */

export interface WorkletDiag {
  /** Render calls in this report window. */
  calls: number;
  /** Total ms spent inside process(). */
  busyMs: number;
  /** Longest single call, ms. */
  maxMs: number;
  /** Calls longer than one quantum's real time. */
  overruns: number;
  /** Real time of one quantum, ms. */
  budgetMs: number;
  /** Which clock timed the calls. */
  clock: 'performance' | 'date';
  /** Longest wall-clock gap between two render calls starting, ms. */
  gapMaxMs: number;
  /** Slowest command handled on the audio thread, ms, and which one. */
  msgMaxMs: number;
  msgType: string;
}

export interface DiagEvent {
  /** performance.now() at the event. */
  t: number;
  kind: string;
  detail: string;
}

export interface DiagSnapshot {
  since: number;
  clock: WorkletDiag['clock'] | null;
  budgetMs: number;
  /** Recent audio-thread load (last report window), % of real time. */
  loadPct: number;
  /** Highest window-average load seen. */
  loadPeakPct: number;
  /** Longest single render call seen, as % of one quantum. */
  worstCallPct: number;
  overruns: number;
  /** Times the audio thread went this long without being asked to render at all. */
  stalls: number;
  longestStallMs: number;
  /** Slowest command handled on the audio thread. */
  slowestCommand: { type: string; ms: number } | null;
  dropouts: number;
  lostMs: number;
  dropoutMethod: 'getOutputTimestamp' | 'currentTime' | 'native-callback' | 'unavailable';
  browserUnderruns: { events: number; durationMs: number } | null;
  longTasks: number | null;
  longestTaskMs: number;
  visibility: string;
  events: DiagEvent[];
}

type Listener = () => void;
type PlaybackStats = { underrunEvents?: number; underrunDuration?: number };

const MAX_EVENTS = 300;
/** Below this, clock jitter; above it, the device ran dry. */
const DROPOUT_MIN_MS = 12;

class Diagnostics {
  private s: DiagSnapshot = this.fresh();
  private readonly listeners = new Set<Listener>();
  private ctx: AudioContext | null = null;
  private timer: ReturnType<typeof setInterval> | null = null;
  private lastCtx = 0;
  private lastWall = 0;
  private statsBase: { events: number; durationMs: number } | null = null;
  private observer: PerformanceObserver | null = null;
  private notifyQueued = false;
  private hooked = false;
  private requested = 'playback';

  private fresh(): DiagSnapshot {
    return {
      since: typeof performance !== 'undefined' ? performance.now() : 0,
      clock: null,
      budgetMs: 0,
      loadPct: 0,
      loadPeakPct: 0,
      worstCallPct: 0,
      overruns: 0,
      stalls: 0,
      longestStallMs: 0,
      slowestCommand: null,
      dropouts: 0,
      lostMs: 0,
      dropoutMethod: 'unavailable',
      browserUnderruns: null,
      longTasks: null,
      longestTaskMs: 0,
      visibility: typeof document !== 'undefined' ? document.visibilityState : 'n/a',
      events: [],
    };
  }

  subscribe(l: Listener): () => void {
    this.listeners.add(l);
    return () => this.listeners.delete(l);
  }

  snapshot(): DiagSnapshot {
    return this.s;
  }

  private changed(): void {
    // Coalesce: many events in one tick → one React update.
    if (this.notifyQueued) return;
    this.notifyQueued = true;
    queueMicrotask(() => {
      this.notifyQueued = false;
      this.s = { ...this.s, events: this.s.events };
      this.listeners.forEach((l) => l());
    });
  }

  log(kind: string, detail = ''): void {
    const ev: DiagEvent = { t: performance.now(), kind, detail };
    const events = this.s.events.length >= MAX_EVENTS ? this.s.events.slice(-MAX_EVENTS + 1) : this.s.events.slice();
    events.push(ev);
    this.s.events = events;
    this.changed();
  }

  reset(): void {
    const keep = { clock: this.s.clock, budgetMs: this.s.budgetMs, dropoutMethod: this.s.dropoutMethod, longTasks: this.s.longTasks === null ? null : 0 };
    this.s = { ...this.fresh(), ...keep };
    this.statsBase = this.readStats();
    if (this.statsBase) this.s.browserUnderruns = { events: 0, durationMs: 0 };
    this.resync();
    this.log('reset', 'counters cleared');
  }

  /** Report from the audio thread (about every 0.5 s). */
  onWorklet(d: WorkletDiag): void {
    if (d.calls <= 0) return;
    const load = (100 * d.busyMs) / (d.calls * d.budgetMs);
    const worst = (100 * d.maxMs) / d.budgetMs;
    this.s.clock = d.clock;
    this.s.budgetMs = d.budgetMs;
    this.s.loadPct = load;
    this.s.loadPeakPct = Math.max(this.s.loadPeakPct, load);
    this.s.worstCallPct = Math.max(this.s.worstCallPct, worst);
    // A gap well past the browser's own buffering means the thread was not run (or was blocked).
    // Browsers render in batches of their own buffer size (Safari ≈ 2.9 ms, Chromium ≈ 20+ ms),
    // so "late" is measured against that, plus a margin.
    const batchMs = Math.max(d.budgetMs, (this.ctx?.baseLatency ?? 0) * 1000);
    if (d.gapMaxMs > batchMs + Math.max(10, batchMs * 0.5)) {
      this.s.stalls++;
      this.s.longestStallMs = Math.max(this.s.longestStallMs, d.gapMaxMs);
      this.log('stall', `audio thread not run for ${d.gapMaxMs.toFixed(0)} ms (no render calls)`);
    }
    if (d.msgMaxMs >= 2) {
      if (!this.s.slowestCommand || d.msgMaxMs > this.s.slowestCommand.ms) this.s.slowestCommand = { type: d.msgType, ms: d.msgMaxMs };
      this.log('command', `'${d.msgType}' took ${d.msgMaxMs.toFixed(0)} ms on the audio thread`);
    }
    if (d.overruns > 0) {
      this.s.overruns += d.overruns;
      this.log('overrun', `${d.overruns} slow render call${d.overruns > 1 ? 's' : ''}, worst ${d.maxMs.toFixed(2)} ms of ${d.budgetMs.toFixed(2)} ms`);
    }
    this.changed();
  }

  private nativeKey = '';

  /**
   * Native engine: there is no browser clock to watch. A dropout is a real-time
   * callback that took longer than the audio it had to produce (the device ran dry).
   */
  attachNative(info: { deviceName: string; streamRate: number; deviceRate: number; exclusiveHeld: boolean; bufferFrames: number; bufferFixed: boolean; converted: boolean; sourceRate: number }): void {
    this.s.dropoutMethod = 'native-callback';
    this.s.clock = 'performance';
    this.s.budgetMs = info.streamRate ? (1000 * info.bufferFrames) / info.streamRate : 0;
    this.requested = `${info.bufferFrames} frames${info.bufferFixed ? '' : ' (device default used)'}`;
    const key = `${info.deviceName}|${info.streamRate}|${info.exclusiveHeld}|${info.bufferFrames}|${info.converted}`;
    if (key === this.nativeKey) return;
    this.nativeKey = key;
    this.hookPage();
    this.log(
      'start',
      `native · “${info.deviceName}” · stream ${info.streamRate} Hz (device ${info.deviceRate ? `${info.deviceRate} Hz` : 'rate unknown'})${info.converted ? ` · converted from ${info.sourceRate} Hz` : ''} · ${info.exclusiveHeld ? 'exclusive' : 'shared'} · buffer ${info.bufferFrames} frames`,
    );
  }

  /** Native engine telemetry: callbacks that overran, and the worst callback time as a fraction of its buffer. */
  onNative(overruns: number, worstRatio: number): void {
    const pct = worstRatio * 100;
    this.s.loadPct = pct;
    this.s.loadPeakPct = Math.max(this.s.loadPeakPct, pct);
    this.s.worstCallPct = Math.max(this.s.worstCallPct, pct);
    if (overruns > 0) {
      this.s.overruns += overruns;
      this.s.dropouts += overruns;
      this.s.lostMs += overruns * this.s.budgetMs;
      this.log('dropout', `${overruns} native callback${overruns > 1 ? 's' : ''} ran past ${this.s.budgetMs.toFixed(1)} ms of audio`);
    }
    this.changed();
  }

  private hookPage(): void {
    if (typeof document === 'undefined' || this.hooked) return;
    this.hooked = true;
    document.addEventListener('visibilitychange', () => {
      this.s.visibility = document.visibilityState;
      this.log('visibility', document.visibilityState);
      this.resync();
    });
    window.addEventListener('focus', () => this.log('focus', 'window focused'));
    window.addEventListener('blur', () => this.log('focus', 'window lost focus'));
  }

  /** Start watching an AudioContext's output clock. */
  attach(ctx: AudioContext, requested = 'playback'): void {
    this.ctx = ctx;
    this.requested = requested;
    this.s.dropoutMethod = typeof ctx.getOutputTimestamp === 'function' ? 'getOutputTimestamp' : 'currentTime';
    this.statsBase = this.readStats();
    this.resync();
    if (!this.timer) {
      this.timer = setInterval(() => this.poll(), 250);
      (this.timer as { unref?: () => void }).unref?.();
    }
    this.hookPage();
    this.observeLongTasks();
    const out = (ctx as AudioContext & { outputLatency?: number }).outputLatency;
    this.log(
      'start',
      `context ${ctx.sampleRate} Hz · buffer requested ${requested} · base latency ${((ctx.baseLatency ?? 0) * 1000).toFixed(1)} ms · output latency ${typeof out === 'number' ? `${(out * 1000).toFixed(1)} ms` : 'not reported'}`,
    );
  }

  private observeLongTasks(): void {
    if (this.observer || typeof PerformanceObserver === 'undefined') return;
    if (!PerformanceObserver.supportedEntryTypes?.includes('longtask')) return;
    this.s.longTasks = 0;
    this.observer = new PerformanceObserver((list) => {
      for (const e of list.getEntries()) {
        this.s.longTasks = (this.s.longTasks ?? 0) + 1;
        this.s.longestTaskMs = Math.max(this.s.longestTaskMs, e.duration);
        if (e.duration >= 100) this.log('long task', `main thread busy ${Math.round(e.duration)} ms`);
      }
      this.changed();
    });
    this.observer.observe({ type: 'longtask', buffered: false });
  }

  private readStats(): { events: number; durationMs: number } | null {
    const st = (this.ctx as (AudioContext & { playbackStats?: PlaybackStats }) | null)?.playbackStats;
    if (!st || typeof st.underrunEvents !== 'number') return null;
    return { events: st.underrunEvents, durationMs: (st.underrunDuration ?? 0) * 1000 };
  }

  private clockNow(): { audioMs: number; wallMs: number } | null {
    const ctx = this.ctx;
    if (!ctx) return null;
    if (typeof ctx.getOutputTimestamp === 'function') {
      const ts = ctx.getOutputTimestamp();
      if (ts.contextTime !== undefined && ts.performanceTime !== undefined && ts.performanceTime > 0) {
        // Pair (audio time, wall time it reached the speakers). After a dropout the
        // wall time has moved on further than the audio time; the gap is what was lost.
        return { audioMs: ts.contextTime * 1000, wallMs: ts.performanceTime };
      }
    }
    return { audioMs: ctx.currentTime * 1000, wallMs: performance.now() };
  }

  private resync(): void {
    const c = this.clockNow();
    if (!c) return;
    this.lastCtx = c.audioMs;
    this.lastWall = c.wallMs;
  }

  /** Compare the output clock with real time (runs every 250 ms; public for tests). */
  poll(): void {
    const ctx = this.ctx;
    if (!ctx) return;
    if (ctx.state !== 'running') {
      this.resync();
      return;
    }
    const c = this.clockNow();
    if (!c) return;
    const lag = c.wallMs - this.lastWall - (c.audioMs - this.lastCtx);
    if (lag >= DROPOUT_MIN_MS) {
      this.s.dropouts++;
      this.s.lostMs += lag;
      this.log('dropout', `output fell ${Math.round(lag)} ms behind real time`);
    }
    this.lastCtx = c.audioMs;
    this.lastWall = c.wallMs;
    const st = this.readStats();
    if (st && this.statsBase) {
      const events = st.events - this.statsBase.events;
      const prev = this.s.browserUnderruns?.events ?? 0;
      this.s.browserUnderruns = { events, durationMs: st.durationMs - this.statsBase.durationMs };
      if (events > prev) this.log('underrun', `browser reported ${events - prev} underrun${events - prev > 1 ? 's' : ''}`);
    }
    this.changed();
  }

  /** Output buffer as requested and as granted right now (so a report stands on its own after a reset). */
  private outputLine(): string {
    const ctx = this.ctx as (AudioContext & { outputLatency?: number }) | null;
    if (!ctx) return 'output: no audio context yet';
    const out = typeof ctx.outputLatency === 'number' ? `${(ctx.outputLatency * 1000).toFixed(1)} ms` : 'not reported';
    const iso = (globalThis as { crossOriginIsolated?: boolean }).crossOriginIsolated === true ? 'shared memory' : 'no shared memory';
    return `output: buffer requested ${this.requested} · ${iso} · granted base ${((ctx.baseLatency ?? 0) * 1000).toFixed(1)} ms · output latency ${out} · ${ctx.sampleRate} Hz · ${ctx.state}`;
  }

  /** Plain-text report for pasting into a chat or bug. */
  report(): string {
    const s = this.s;
    const t0 = s.since;
    const lines = [
      `VELIQ diagnostics — ${new Date().toISOString()} — ${navigator.userAgent}`,
      `window ${((performance.now() - t0) / 1000).toFixed(0)} s · visibility ${s.visibility}`,
      this.outputLine(),
      `audio thread: load ${s.loadPct.toFixed(0)} % (peak ${s.loadPeakPct.toFixed(0)} %), worst call ${s.worstCallPct.toFixed(0)} % of a quantum, overruns ${s.overruns} [clock: ${s.clock ?? '—'}]`,
      `stalls (audio thread not run): ${s.stalls}${s.stalls ? `, longest ${Math.round(s.longestStallMs)} ms` : ''} · slowest command: ${s.slowestCommand ? `'${s.slowestCommand.type}' ${Math.round(s.slowestCommand.ms)} ms` : 'none ≥ 2 ms'}`,
      `dropouts: ${s.dropouts} (${Math.round(s.lostMs)} ms lost) [${s.dropoutMethod}]`,
      `browser underruns: ${s.browserUnderruns ? `${s.browserUnderruns.events} (${Math.round(s.browserUnderruns.durationMs)} ms)` : 'not reported by this browser'}`,
      `main-thread long tasks: ${s.longTasks === null ? 'not observable' : `${s.longTasks} (longest ${Math.round(s.longestTaskMs)} ms)`}`,
      '— events —',
      ...s.events.map((e) => `+${((e.t - t0) / 1000).toFixed(2).padStart(8)} s  ${e.kind.padEnd(11)} ${e.detail}`),
    ];
    return lines.join('\n');
  }
}

export const diagnostics = new Diagnostics();

if (typeof window !== 'undefined') {
  (window as unknown as { __veliqDiag?: unknown }).__veliqDiag = {
    snapshot: () => diagnostics.snapshot(),
    report: () => diagnostics.report(),
    reset: () => diagnostics.reset(),
  };
}
