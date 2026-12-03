/**
 * Loudness compensation from the ISO 226:2003 equal-loudness contours. Turning the volume down
 * lowers the listening level (phon); the ear then loses bass (and some extreme treble) faster
 * than midrange. The compensation restores the balance heard at the reference level with a low
 * and a high shelf, nothing at the reference itself.
 */
import type { EqBand } from './parametricEq';

const F = [20, 25, 31.5, 40, 50, 63, 80, 100, 125, 160, 200, 250, 315, 400, 500, 630, 800, 1000, 1250, 1600, 2000, 2500, 3150, 4000, 5000, 6300, 8000, 10000, 12500];
const AF = [0.532, 0.506, 0.48, 0.455, 0.432, 0.409, 0.387, 0.367, 0.349, 0.33, 0.315, 0.301, 0.288, 0.276, 0.267, 0.259, 0.253, 0.25, 0.246, 0.244, 0.243, 0.243, 0.243, 0.242, 0.242, 0.245, 0.254, 0.271, 0.301];
const LU = [-31.6, -27.2, -23, -19.1, -15.9, -13, -10.3, -8.1, -6.2, -4.5, -3.1, -2, -1.1, -0.4, 0, 0.3, 0.5, 0, -2.7, -4.1, -1, 1.7, 2.5, 1.2, -2.1, -7.1, -11.2, -10.7, -3.1];
const TF = [78.5, 68.7, 59.5, 51.1, 44, 37.5, 31.5, 26.5, 22.1, 17.9, 14.4, 11.4, 8.6, 6.2, 4.4, 3, 2.2, 2.4, 3.5, 1.7, -1.3, -4.2, -6, -5.4, -1.5, 6, 12.6, 13.9, 12.3];

/** Sound pressure level (dB SPL) of a tone at table frequency index `i` that sounds `phon` loud. */
function splAt(i: number, phon: number): number {
  const Af = 4.47e-3 * (Math.pow(10, 0.025 * phon) - 1.15) + Math.pow(0.4 * Math.pow(10, (TF[i] + LU[i]) / 10 - 9), AF[i]);
  return (10 / AF[i]) * Math.log10(Af) - LU[i] + 94;
}

/** ISO 226:2003 SPL at frequency f (Hz) for loudness `phon`, interpolated on log frequency. */
export function iso226Spl(f: number, phon: number): number {
  const p = Math.min(90, Math.max(20, phon));
  if (f <= F[0]) return splAt(0, p);
  if (f >= F[F.length - 1]) return splAt(F.length - 1, p);
  let i = 0;
  while (F[i + 1] < f) i++;
  const t = Math.log(f / F[i]) / Math.log(F[i + 1] / F[i]);
  return splAt(i, p) * (1 - t) + splAt(i + 1, p) * t;
}

/** Boost (dB) a frequency needs at `phon` to sound as balanced (against 1 kHz) as at `refPhon`. */
export function compensationDb(f: number, phon: number, refPhon: number): number {
  const rel = (ph: number) => iso226Spl(f, ph) - iso226Spl(1000, ph);
  return rel(phon) - rel(refPhon);
}

export const LOUDNESS_MAX_BASS_DB = 12;
export const LOUDNESS_MAX_TREBLE_DB = 6;

/**
 * The two shelves for a volume setting. `volumeDb` ≤ 0 is how far below the reference the
 * knob is; `refPhon` is the loudness the reference (0 dB) corresponds to.
 */
export function loudnessShelves(volumeDb: number, refPhon: number): { bassDb: number; trebleDb: number; bands: EqBand[] } {
  const att = Math.max(0, -volumeDb);
  if (!Number.isFinite(att) || att < 0.5) return { bassDb: 0, trebleDb: 0, bands: [] };
  const phon = refPhon - att;
  const bassDb = Math.round(Math.min(LOUDNESS_MAX_BASS_DB, Math.max(0, compensationDb(40, phon, refPhon))) * 10) / 10;
  const trebleDb = Math.round(Math.min(LOUDNESS_MAX_TREBLE_DB, Math.max(0, compensationDb(12500, phon, refPhon))) * 10) / 10;
  const bands: EqBand[] = [];
  if (bassDb > 0.05) bands.push({ kind: 'lowShelf', freq: 100, gainDb: bassDb, q: 0.71, enabled: true });
  if (trebleDb > 0.05) bands.push({ kind: 'highShelf', freq: 9000, gainDb: trebleDb, q: 0.71, enabled: true });
  return { bassDb, trebleDb, bands };
}
