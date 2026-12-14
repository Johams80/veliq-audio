/**
 * Headphone correction from AutoEq (github.com/jaakkopasanen/AutoEq, MIT licence): measured
 * frequency responses of thousands of headphones, each with a parametric EQ that brings it to
 * a neutral target. VELIQ downloads the index and selected profile on demand. The same
 * Equalizer APO style parser also accepts user-provided parametric filters for speakers and rooms.
 */
import type { EqBand, EqBandKind } from './parametricEq';

export const AUTOEQ_RAW = 'https://raw.githubusercontent.com/jaakkopasanen/AutoEq/master/results';

export interface AutoEqEntry {
  name: string;
  /** Measurement source (e.g. oratory1990, crinacle). */
  source: string;
  /** Path under results/, e.g. "oratory1990/over-ear/Sennheiser HD 650". */
  path: string;
}

/** Parse results/INDEX.md: lines like "- [Name](./source/type/Name) by source". */
export function parseAutoEqIndex(md: string): AutoEqEntry[] {
  const out: AutoEqEntry[] = [];
  // Some folder names contain literal parentheses, so match the closing delimiter at the end of the entry.
  const entry = /^[ \t]*-[ \t]+\[([^\]\r\n]+)\]\(\.\/(.+?)\)(?:[ \t]+by[ \t]+(.+?))?[ \t]*\r?$/gm;
  for (const [, name, destination, measurement] of md.matchAll(entry)) {
    try {
      const path = decodeURIComponent(destination).replace(/\/$/, '');
      const source = (measurement ?? path.split('/')[0]).trim();
      out.push({ name: name.trim(), source, path });
    } catch {
      // Ignore a malformed URL escape without dropping the rest of the index.
    }
  }
  return out;
}

export function parametricUrl(e: AutoEqEntry): string {
  const folder = e.path.split('/').pop() ?? e.name;
  return `${AUTOEQ_RAW}/${e.path.split('/').map(encodeURIComponent).join('/')}/${encodeURIComponent(`${folder} ParametricEQ.txt`)}`;
}

const KIND: Record<string, EqBandKind> = { PK: 'bell', PEQ: 'bell', LSC: 'lowShelf', LS: 'lowShelf', LSQ: 'lowShelf', HSC: 'highShelf', HS: 'highShelf', HSQ: 'highShelf', HP: 'lowCut', HPQ: 'lowCut', LP: 'highCut', LPQ: 'highCut' };

/** Parse an EqualizerAPO-style ParametricEQ.txt ("Preamp: -6 dB", "Filter 1: ON PK Fc 105 Hz Gain 6 dB Q 0.7"). */
export function parseParametricEq(txt: string): { preampDb: number; bands: EqBand[] } {
  const pre = /Preamp:\s*(-?[\d.]+)\s*dB/i.exec(txt);
  const bands: EqBand[] = [];
  for (const line of txt.split(/\r?\n/)) {
    const m = /Filter\s*\d*\s*:\s*(ON|OFF)\s+([A-Z]+)\s+Fc\s+([\d.]+)\s*Hz(?:\s+Gain\s+(-?[\d.]+)\s*dB)?(?:\s+Q\s+([\d.]+))?/i.exec(line);
    if (!m) continue;
    const kind = KIND[m[2].toUpperCase()];
    if (!kind) continue;
    bands.push({ kind, freq: Number(m[3]), gainDb: m[4] ? Number(m[4]) : 0, q: m[5] ? Number(m[5]) : 0.71, enabled: m[1].toUpperCase() === 'ON' });
  }
  return { preampDb: pre ? Number(pre[1]) : 0, bands };
}
