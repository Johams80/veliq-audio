/**
 * Theme tokens → CSS custom properties, with a WCAG contrast safeguard so the
 * custom colour picker can never make accents unreadable on the obsidian base.
 */
export const THEME_DEFAULTS = {
  bgBase: '#0A0B0E',
  bgElevated: '#12151C',
  accentPrimary: '#00E5FF',
  accentSecondary: '#8B5CF6',
  textPrimary: '#E8ECF4',
  textMuted: '#8A93A6',
} as const;

export type ThemeTokens = { -readonly [K in keyof typeof THEME_DEFAULTS]: string };

export const CSS_VARS: Record<keyof ThemeTokens, string> = {
  bgBase: '--bg-base',
  bgElevated: '--bg-elevated',
  accentPrimary: '--accent-primary',
  accentSecondary: '--accent-secondary',
  textPrimary: '--text-primary',
  textMuted: '--text-muted',
};

/** Minimum contrast of an accent against --bg-base (WCAG AA for UI graphics/large text is 3:1; we require 4.5). */
export const MIN_ACCENT_CONTRAST = 4.5;

export interface Rgb {
  r: number;
  g: number;
  b: number;
}

export function parseHex(hex: string): Rgb | null {
  const m = /^#?([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(hex.trim());
  if (!m) return null;
  let h = m[1]!;
  if (h.length === 3) h = h.split('').map((c) => c + c).join('');
  const n = parseInt(h, 16);
  return { r: (n >> 16) & 255, g: (n >> 8) & 255, b: n & 255 };
}

export function toHex({ r, g, b }: Rgb): string {
  const c = (v: number) => Math.round(Math.min(255, Math.max(0, v))).toString(16).padStart(2, '0');
  return `#${c(r)}${c(g)}${c(b)}`.toUpperCase();
}

function channelLuminance(v: number): number {
  const s = v / 255;
  return s <= 0.04045 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
}

export function relativeLuminance(rgb: Rgb): number {
  return 0.2126 * channelLuminance(rgb.r) + 0.7152 * channelLuminance(rgb.g) + 0.0722 * channelLuminance(rgb.b);
}

export function contrastRatio(a: string, b: string): number {
  const ra = parseHex(a);
  const rb = parseHex(b);
  if (!ra || !rb) return 1;
  const la = relativeLuminance(ra);
  const lb = relativeLuminance(rb);
  const [hi, lo] = la > lb ? [la, lb] : [lb, la];
  return (hi + 0.05) / (lo + 0.05);
}

export interface ContrastResult {
  color: string;
  adjusted: boolean;
  ratio: number;
}

/**
 * Returns `color` unchanged if it meets `minRatio` against `background`;
 * otherwise mixes it toward white in small steps until it does.
 */
export function ensureContrast(color: string, background: string, minRatio = MIN_ACCENT_CONTRAST): ContrastResult {
  const rgb = parseHex(color);
  if (!rgb) return { color: THEME_DEFAULTS.accentPrimary, adjusted: true, ratio: contrastRatio(THEME_DEFAULTS.accentPrimary, background) };
  let ratio = contrastRatio(color, background);
  if (ratio >= minRatio) return { color: toHex(rgb), adjusted: false, ratio };
  for (let t = 0.05; t <= 1.0001; t += 0.05) {
    const mixed = toHex({ r: rgb.r + (255 - rgb.r) * t, g: rgb.g + (255 - rgb.g) * t, b: rgb.b + (255 - rgb.b) * t });
    ratio = contrastRatio(mixed, background);
    if (ratio >= minRatio) return { color: mixed, adjusted: true, ratio };
  }
  return { color: '#FFFFFF', adjusted: true, ratio: contrastRatio('#FFFFFF', background) };
}

/** Writes tokens to :root custom properties. Accents are contrast-guarded. */
export function applyTheme(tokens: ThemeTokens, root: HTMLElement = document.documentElement): ThemeTokens {
  const safe: ThemeTokens = {
    ...tokens,
    accentPrimary: ensureContrast(tokens.accentPrimary, tokens.bgBase).color,
    accentSecondary: ensureContrast(tokens.accentSecondary, tokens.bgBase, 3).color,
  };
  (Object.keys(CSS_VARS) as (keyof ThemeTokens)[]).forEach((k) => root.style.setProperty(CSS_VARS[k], safe[k]));
  return safe;
}

/** Reads the live value of a theme CSS variable (for canvas renderers). */
export function readCssVar(name: string, fallback: string): string {
  if (typeof document === 'undefined') return fallback;
  const v = getComputedStyle(document.documentElement).getPropertyValue(name).trim();
  return v || fallback;
}
