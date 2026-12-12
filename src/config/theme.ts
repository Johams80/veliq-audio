export const THEME_DEFAULTS = {
  bgBase: '#0A0B0E', bgElevated: '#12151C', accentPrimary: '#00E5FF', accentSecondary: '#8B5CF6',
  textPrimary: '#E8ECF4', textMuted: '#8A93A6',
} as const;

export type ThemeTokens = { -readonly [K in keyof typeof THEME_DEFAULTS]: string };
export type ThemeId = 'obsidian' | 'arctic' | 'midnight' | 'emerald' | 'amber' | 'rose' | 'sakura' | 'ocean' | 'amethyst' | 'copper' | 'mono';

export const THEMES: Record<ThemeId, { name: string; mood: string; tokens: ThemeTokens }> = {
  obsidian: { name: 'Obsidian', mood: 'Cyan · violet', tokens: { ...THEME_DEFAULTS } },
  arctic: { name: 'Arctic glass', mood: 'Glacier · sky', tokens: { bgBase: '#09151B', bgElevated: '#10232D', accentPrimary: '#79E3F2', accentSecondary: '#61A9FF', textPrimary: '#E6F7FA', textMuted: '#90ADB8' } },
  midnight: { name: 'Midnight', mood: 'Electric blue · indigo', tokens: { bgBase: '#0B0D1C', bgElevated: '#151831', accentPrimary: '#76A7FF', accentSecondary: '#9B8CFF', textPrimary: '#EAECFF', textMuted: '#969BB9' } },
  emerald: { name: 'Emerald room', mood: 'Jade · mint', tokens: { bgBase: '#0B1512', bgElevated: '#12231D', accentPrimary: '#66D7A6', accentSecondary: '#A3D876', textPrimary: '#E6F4EC', textMuted: '#95AEA0' } },
  amber: { name: 'Amber glow', mood: 'Honey · cream', tokens: { bgBase: '#19130D', bgElevated: '#292016', accentPrimary: '#FFC66D', accentSecondary: '#F08B61', textPrimary: '#FFF3DF', textMuted: '#B9A78C' } },
  rose: { name: 'Rosewood', mood: 'Rose · champagne', tokens: { bgBase: '#190E14', bgElevated: '#291722', accentPrimary: '#FF8FAF', accentSecondary: '#F4B77B', textPrimary: '#FFEAF1', textMuted: '#B99AA8' } },
  sakura: { name: 'Sakura dusk', mood: 'Pink · periwinkle', tokens: { bgBase: '#17101B', bgElevated: '#25192B', accentPrimary: '#FFA4D0', accentSecondary: '#AFA1FF', textPrimary: '#F9ECF7', textMuted: '#B5A0B8' } },
  ocean: { name: 'Deep ocean', mood: 'Aqua · seafoam', tokens: { bgBase: '#071417', bgElevated: '#0E2226', accentPrimary: '#56D8C8', accentSecondary: '#5BB9E8', textPrimary: '#E1F7F4', textMuted: '#8EAFAC' } },
  amethyst: { name: 'Amethyst', mood: 'Lilac · orchid', tokens: { bgBase: '#120F1B', bgElevated: '#20192D', accentPrimary: '#C4A0FF', accentSecondary: '#FF90D1', textPrimary: '#F2EAFE', textMuted: '#A99BBE' } },
  copper: { name: 'Copper studio', mood: 'Copper · sage', tokens: { bgBase: '#17110F', bgElevated: '#271B16', accentPrimary: '#F2A477', accentSecondary: '#C5CE8B', textPrimary: '#F8ECE4', textMuted: '#B29B8D' } },
  mono: { name: 'Silverline', mood: 'Silver · ice', tokens: { bgBase: '#101216', bgElevated: '#1C2027', accentPrimary: '#C1D0E2', accentSecondary: '#8FAED2', textPrimary: '#F0F3F8', textMuted: '#9EA7B5' } },
};

export const CSS_VARS: Record<keyof ThemeTokens, string> = {
  bgBase: '--bg-base', bgElevated: '--bg-elevated', accentPrimary: '--accent-primary',
  accentSecondary: '--accent-secondary', textPrimary: '--text-primary', textMuted: '--text-muted',
};
export const MIN_ACCENT_CONTRAST = 4.5;

export interface Rgb { r: number; g: number; b: number }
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
  const ra = parseHex(a); const rb = parseHex(b);
  if (!ra || !rb) return 1;
  const la = relativeLuminance(ra); const lb = relativeLuminance(rb);
  const [hi, lo] = la > lb ? [la, lb] : [lb, la];
  return (hi + 0.05) / (lo + 0.05);
}
export interface ContrastResult { color: string; adjusted: boolean; ratio: number }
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
export function applyTheme(tokens: ThemeTokens, root: HTMLElement = document.documentElement): ThemeTokens {
  const safe: ThemeTokens = {
    ...tokens,
    accentPrimary: ensureContrast(tokens.accentPrimary, tokens.bgBase).color,
    accentSecondary: ensureContrast(tokens.accentSecondary, tokens.bgBase, 3).color,
  };
  (Object.keys(CSS_VARS) as (keyof ThemeTokens)[]).forEach((k) => root.style.setProperty(CSS_VARS[k], safe[k]));
  return safe;
}
export function readCssVar(name: string, fallback: string): string {
  if (typeof document === 'undefined') return fallback;
  return getComputedStyle(document.documentElement).getPropertyValue(name).trim() || fallback;
}
