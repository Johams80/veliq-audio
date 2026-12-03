import type { EqBand } from './parametricEq';

/**
 * Starting points built from standard tonal-balance practice: gentle slopes, wide Qs for
 * broad colour, narrow cuts only where they target a specific problem, and a protective
 * low cut wherever bass is raised. Each is a shape, not a calibration: what sounds right
 * depends on the headphones or speakers and the recording.
 */
export interface EqPreset {
  id: string;
  label: string;
  hint: string;
  bands: EqBand[];
}

const bell = (freq: number, gainDb: number, q: number): EqBand => ({ kind: 'bell', freq, gainDb, q, enabled: true });
const lowShelf = (freq: number, gainDb: number, q = 0.71): EqBand => ({ kind: 'lowShelf', freq, gainDb, q, enabled: true });
const highShelf = (freq: number, gainDb: number, q = 0.71): EqBand => ({ kind: 'highShelf', freq, gainDb, q, enabled: true });
const lowCut = (freq: number, q = 0.71): EqBand => ({ kind: 'lowCut', freq, gainDb: 0, q, enabled: true });

export const EQ_PRESETS: EqPreset[] = [
  { id: 'flat', label: 'Flat', hint: 'No EQ: the signal passes untouched', bands: [] },
  {
    id: 'warm',
    label: 'Warm',
    hint: 'Fuller lows, softer top: long listening',
    bands: [lowShelf(120, 2.5), bell(3000, -1, 1), highShelf(9000, -1.5)],
  },
  {
    id: 'bass',
    label: 'Clean bass',
    hint: 'More low end without mud',
    bands: [lowCut(18), lowShelf(90, 4), bell(260, -1.2, 1.1)],
  },
  {
    id: 'sub',
    label: 'Deep sub',
    hint: 'Weight under 60 Hz; kick and 808s',
    bands: [lowCut(20), bell(45, 4, 0.9), bell(180, -1, 1.2)],
  },
  {
    id: 'harman',
    label: 'Headphone warmth',
    hint: 'Harman-style bass shelf and softened treble (approximate)',
    bands: [lowShelf(105, 4.5), bell(200, -1, 0.9), bell(3200, 1, 1.2), highShelf(10000, -2)],
  },
  {
    id: 'vocal',
    label: 'Vocal presence',
    hint: 'Voices forward, less boxiness',
    bands: [bell(300, -1.5, 1.2), bell(2800, 2.5, 1)],
  },
  {
    id: 'clarity',
    label: 'Clarity',
    hint: 'Clears low-mid mud, adds definition',
    bands: [bell(250, -2, 1), bell(4000, 1.5, 0.9), highShelf(10000, 1.5)],
  },
  {
    id: 'air',
    label: 'Air',
    hint: 'Open, airy top end',
    bands: [highShelf(11000, 3)],
  },
  {
    id: 'deharsh',
    label: 'De-harsh',
    hint: 'Tames glare and sibilance',
    bands: [bell(3200, -2.5, 1.4), bell(7000, -2, 2.5)],
  },
  {
    id: 'loudness',
    label: 'Low volume',
    hint: 'Equal-loudness lift for quiet listening',
    bands: [lowShelf(100, 6), highShelf(10000, 3)],
  },
  {
    id: 'v',
    label: 'Club V',
    hint: 'Punchy lows and crisp highs',
    bands: [lowCut(20), lowShelf(80, 4), bell(1000, -2.5, 0.7), highShelf(9000, 3)],
  },
];
