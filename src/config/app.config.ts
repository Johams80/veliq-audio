/**
 * Versioned application configuration. Every tunable constant that shapes
 * behaviour (screen-mode sizing, meter calibration, DSP defaults, routing
 * profiles) lives here so it can be audited in one place.
 */
export const APP_CONFIG = {
  version: '0.1.0',
  configSchema: 1,

  /** The only screen modes that exist: the locked stage, fullscreen, and the mini player. */
  screenModes: ['default', 'fullscreen', 'mini'] as const,
  screen: {
    /** `default` stage = this fraction of the display's available area. */
    defaultFraction: 0.82,
    /** Locked design aspect ratio for desktop/tablet stages (width / height). */
    aspect: 16 / 10,
    minWidth: 960,
    minHeight: 600,
    /** Below this display width the stage takes the whole viewport (phones). */
    compactBreakpoint: 820,
    /** Mini player stage (CSS px). The native window shrinks to exactly this and stays on top. */
    mini: { width: 520, height: 168 },
  },

  /** Top-level sections (AGENTS.md §2.3). */
  tabs: [
    { id: 'listen', label: 'Listen' },
    { id: 'sound', label: 'Sound' },
    { id: 'studio', label: 'Analyze' },
    { id: 'settings', label: 'Settings' },
  ] as const,
  /** Contextual sub-tabs. A section with a single page has none. */
  subTabs: {
    listen: [
      { id: 'nowPlaying', label: 'Now Playing' },
      { id: 'tracks', label: 'Tracks' },
      { id: 'favorites', label: 'Favorites' },
      { id: 'playlists', label: 'Playlists' },
    ],
    sound: [
      { id: 'levels', label: 'Levels & Tone' },
      { id: 'eq', label: 'Equalizer' },
      { id: 'listening', label: 'Listening' },
    ],
    studio: [
      { id: 'spectrogram', label: 'Spectrogram' },
      { id: 'spectrum', label: 'Spectrum' },
      { id: 'peakHold', label: 'Peak Hold' },
      { id: 'chain', label: 'Signal Path' },
    ],
    settings: [
      { id: 'playback', label: 'Playback' },
      { id: 'loudness', label: 'Loudness' },
      { id: 'output', label: 'Output' },
      { id: 'library', label: 'Library' },
      { id: 'appearance', label: 'Appearance' },
      { id: 'system', label: 'System' },
    ],
  } as const,

  analyzeGraphs: {
    spectrum: [
      { id: 'fft', label: 'Live FFT' },
      { id: 'octaves', label: 'Octave Bands' },
      { id: 'vector', label: 'Vectorscope' },
      { id: 'scope', label: 'Oscilloscope' },
      { id: 'phase', label: 'Phase History' },
    ],
    peakHold: [
      { id: 'output', label: 'Output Peaks' },
      { id: 'frequency', label: 'Frequency Peaks' },
      { id: 'loudness', label: 'Loudness' },
      { id: 'source', label: 'Source Measurements' },
    ],
  } as const,

  audio: {
    /** A/B (Processed ↔ Raw Original) linear crossfade, in milliseconds. */
    abCrossfadeMs: 10,
    /** Click-free ramp used for pause, seek and A-B loop wrap. */
    declickMs: 4,
    /** Longest track crossfade, seconds (0 = off, the default: tracks play untouched end to end). */
    trackCrossfadeMaxSec: 15,
    fftSizes: [1024, 2048, 4096, 8192] as const,
    defaultFftSize: 4096,
    /** Analysis hop as a fraction of FFT size (75 % overlap). */
    analysisHopFraction: 0.25,
    // Default 0 dB = unity gain: the source plays at its own level.
    volume: { minDb: -60, maxDb: 0, defaultDb: 0 },
    limiter: {
      defaultEnabled: true,
      defaultCeilingDbtp: -1,
      /** Selectable ceilings (dBTP). −1.0 leaves headroom for lossy encoders/DACs; −0.1 is the hottest safe setting. */
      ceilingOptions: [-1.0, -0.3, -0.1] as const,
      minCeilingDbtp: -6.0,
      maxCeilingDbtp: -0.1,
      lookaheadMs: 1.5,
      releaseMs: 80,
      oversample: 4,
    },
    gainStaging: {
      /** A/B compares at equal loudness when normalize is on. */
      defaultLevelMatch: true,
    },
    normalize: {
      /** 'maxClean': each song as loud as it can go with its true peak at the ceiling (no limiting). */
      defaultMode: 'maxClean' as 'maxClean' | 'target',
      /** Used in 'target' mode. */
      defaultTargetLufs: -14,
      targetOptions: [
        { lufs: -8, hint: 'Loudest' },
        { lufs: -10, hint: 'Loud' },
        { lufs: -12, hint: 'Balanced' },
        { lufs: -14, hint: 'Default · streaming' },
        { lufs: -16, hint: 'Dynamic' },
        { lufs: -18, hint: 'Hi-fi' },
        { lufs: -23, hint: 'Broadcast' },
      ] as const,
    },
    nativeOnlyExtensions: ['aif', 'aiff', 'aifc', 'dsf', 'dff'] as const,
    browserOnlyExtensions: ['opus'] as const,
    supportedExtensions: ['wav', 'flac', 'mp3', 'ogg', 'oga', 'm4a', 'aac', 'mp4'] as const,
  },

  /**
   * Machined knob finishes. Each is a 5-stop metal ramp used by the brushed
   * conic body, the knurled edge and the turned (concentric) cap.
   */
  knobFinishes: {
    silver: { label: 'Brushed Silver', highlight: '#FBFCFE', light: '#DCE0E6', mid: '#AEB4BD', dark: '#737A84', edge: '#3E434B' },
    gold: { label: 'Champagne Gold', highlight: '#FFF6DA', light: '#F1D287', mid: '#C99D45', dark: '#8C6626', edge: '#4A3412' },
    titanium: { label: 'Titanium', highlight: '#CDD3DC', light: '#909AA6', mid: '#5F6874', dark: '#3A4049', edge: '#1D2127' },
    rose: { label: 'Rose Gold', highlight: '#FFF1EC', light: '#F2C3B4', mid: '#D3907E', dark: '#9A5F52', edge: '#4E2D27' },
    copper: { label: 'Copper', highlight: '#FFE9D6', light: '#E9A36F', mid: '#B8683A', dark: '#7E4122', edge: '#3E1F10' },
    cobalt: { label: 'Cobalt', highlight: '#E3ECFF', light: '#8FA9E8', mid: '#4F6FC0', dark: '#2E4483', edge: '#152043' },
  },
  /** Fallback finish when nothing else applies. The user default is `auto` (follows the theme). */
  defaultKnobFinish: 'silver',

  meter: {
    floorDb: -60,
    topDb: 3,
    /** Analog VU calibration: a sine whose peak is at this dBFS reads 0 VU. */
    vuReferenceDbfs: -18,
    /** Fixed references offered in Settings; 'auto' follows the playback level. */
    vuReferenceOptions: [-18, -14, -10, -6, -3, 0],
    /** Place estimated programme loudness below 0 VU in Auto mode. */
    vuAutoHeadroomDb: 3,
    defaultVuReference: 'auto' as 'auto' | number,
    /** VU ballistics: step reaches 99 % of final reading in this time. */
    vuIntegrationMs: 300,
    /** VU overshoot target (IEC 60268-17 allows 1–1.5 %). */
    vuOvershoot: 0.015,
    vuRangeDb: { min: -20, max: 3 },
    peakHoldMs: 1500,
    peakDecayDbPerSec: 24,
    clipThresholdDbfs: 0,
  },

  spectrogram: {
    minHz: 20,
    floorDb: -120,
    ceilDb: 0,
  },

  /** Output route profiles applied by auto-switching. */
  routeProfiles: {
    hdmi: {
      label: 'HDMI Exclusive',
      requestExclusive: true,
      limiterCeilingDbtp: -0.3,
      note: 'In the native app VELIQ takes exclusive (hog) access to HDMI/DisplayPort outputs. Browsers always mix through the OS.',
    },
    headphone: {
      label: 'Headphone',
      requestExclusive: false,
      limiterCeilingDbtp: -0.3,
      note: 'Wired/USB headphone output.',
    },
    bluetooth: {
      label: 'Bluetooth',
      requestExclusive: false,
      limiterCeilingDbtp: -1.0,
      note: 'Bluetooth re-encodes with a lossy codec; −1 dBTP leaves headroom for the encoder.',
    },
  },
} as const;

export type ScreenMode = (typeof APP_CONFIG.screenModes)[number];
export type TabId = (typeof APP_CONFIG.tabs)[number]['id'];
export type SubTabDef = { readonly id: string; readonly label: string };
export type FftSize = (typeof APP_CONFIG.audio.fftSizes)[number];
export type RouteProfileId = keyof typeof APP_CONFIG.routeProfiles;
export type KnobFinish = keyof typeof APP_CONFIG.knobFinishes;
