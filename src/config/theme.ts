/**
 * VELIQ theme system.
 *
 * A theme is six user-facing tokens (what the presets and the custom picker edit).
 * Everything else the UI paints with — surface scale, hairlines, hover fills,
 * text-on-accent, status colours — is *derived* from those six in `deriveTheme()`,
 * so every theme gets the same crisp structure and only the identity changes.
 *
 * Design rules the presets follow (and tests enforce):
 *  - Surfaces are near-neutral (very low chroma). The accent carries the identity;
 *    tinted backgrounds are what made earlier themes look muddy. Vibrant themes may
 *    carry a little more hue in their (very dark) surfaces, never enough to tint text.
 *  - Accent ≥ 4.5:1 and muted text ≥ 4.5:1 on the raised surface, so presets are
 *    never silently "corrected" at runtime.
 */
import type { KnobFinish } from './app.config';

export const THEME_DEFAULTS = {
  bgBase: '#0B0C0F', bgElevated: '#14161B', accentPrimary: '#22D3EE', accentSecondary: '#8B7CF6',
  textPrimary: '#ECEEF3', textMuted: '#8E95A3',
} as const;

export type ThemeTokens = { -readonly [K in keyof typeof THEME_DEFAULTS]: string };
export type ThemeId =
  | 'obsidian' | 'arctic' | 'midnight' | 'emerald' | 'amber' | 'rose' | 'sakura' | 'ocean' | 'amethyst' | 'copper' | 'mono'
  | 'neon' | 'volt' | 'sunset' | 'ultraviolet' | 'tropic'
  | 'arcade' | 'flamingo' | 'aurora' | 'inferno' | 'plasma';
export const DEFAULT_THEME_ID: ThemeId = 'obsidian';

/** `refined`: restrained accents on neutral surfaces. `vibrant`: saturated accents on deeper, slightly richer surfaces. */
export type ThemeGroup = 'refined' | 'vibrant';
export const THEME_GROUPS: { id: ThemeGroup; label: string }[] = [
  { id: 'refined', label: 'Refined' },
  { id: 'vibrant', label: 'Vibrant' },
];
export interface ThemePreset { name: string; mood: string; group: ThemeGroup; tokens: ThemeTokens }

export const THEMES: Record<ThemeId, ThemePreset> = {
  obsidian: { name: 'Obsidian', mood: 'Cyan · violet', group: 'refined', tokens: { ...THEME_DEFAULTS } },
  arctic: { name: 'Arctic glass', mood: 'Glacier · sky', group: 'refined', tokens: { bgBase: '#0A0E11', bgElevated: '#121920', accentPrimary: '#7DD3FC', accentSecondary: '#A5B4FC', textPrimary: '#EAF2F7', textMuted: '#8D9CA8' } },
  midnight: { name: 'Midnight', mood: 'Electric blue · indigo', group: 'refined', tokens: { bgBase: '#0A0B12', bgElevated: '#13151E', accentPrimary: '#7C9CFF', accentSecondary: '#A78BFA', textPrimary: '#ECEDF7', textMuted: '#9196AE' } },
  emerald: { name: 'Emerald', mood: 'Jade · lime', group: 'refined', tokens: { bgBase: '#0A0D0C', bgElevated: '#131816', accentPrimary: '#34D399', accentSecondary: '#A3E635', textPrimary: '#EAF1ED', textMuted: '#8D9B94' } },
  amber: { name: 'Amber glow', mood: 'Honey · tangerine', group: 'refined', tokens: { bgBase: '#0E0C0A', bgElevated: '#181512', accentPrimary: '#FBBF24', accentSecondary: '#FB923C', textPrimary: '#F4EFE8', textMuted: '#A39A8F' } },
  rose: { name: 'Rosewood', mood: 'Rose · peach', group: 'refined', tokens: { bgBase: '#0F0B0D', bgElevated: '#191416', accentPrimary: '#FB7185', accentSecondary: '#FDBA74', textPrimary: '#F5ECEF', textMuted: '#A6969C' } },
  sakura: { name: 'Sakura dusk', mood: 'Pink · periwinkle', group: 'refined', tokens: { bgBase: '#0E0B10', bgElevated: '#18141B', accentPrimary: '#F9A8D4', accentSecondary: '#A5B4FC', textPrimary: '#F5EDF4', textMuted: '#A397A6' } },
  ocean: { name: 'Deep ocean', mood: 'Teal · sky', group: 'refined', tokens: { bgBase: '#090D0E', bgElevated: '#111819', accentPrimary: '#2DD4BF', accentSecondary: '#38BDF8', textPrimary: '#E8F2F1', textMuted: '#8B9C9B' } },
  amethyst: { name: 'Amethyst', mood: 'Lilac · orchid', group: 'refined', tokens: { bgBase: '#0D0B11', bgElevated: '#17141C', accentPrimary: '#C4B5FD', accentSecondary: '#F0ABFC', textPrimary: '#F1EDF8', textMuted: '#9D96AA' } },
  copper: { name: 'Copper', mood: 'Copper · sage', group: 'refined', tokens: { bgBase: '#0E0C0B', bgElevated: '#181514', accentPrimary: '#F59E6B', accentSecondary: '#BEC98A', textPrimary: '#F4EEEA', textMuted: '#A3988F' } },
  mono: { name: 'Silverline', mood: 'Silver · slate', group: 'refined', tokens: { bgBase: '#0C0D0F', bgElevated: '#16181B', accentPrimary: '#E2E8F0', accentSecondary: '#94A3B8', textPrimary: '#F1F3F6', textMuted: '#969CA6' } },
  neon: { name: 'Neon Tokyo', mood: 'Magenta · electric cyan', group: 'vibrant', tokens: { bgBase: '#0B0911', bgElevated: '#16121F', accentPrimary: '#FF3EA5', accentSecondary: '#22E3FF', textPrimary: '#F6EEF8', textMuted: '#A497AE' } },
  volt: { name: 'Volt', mood: 'Acid lime · laser blue', group: 'vibrant', tokens: { bgBase: '#090B08', bgElevated: '#131711', accentPrimary: '#C6FF3D', accentSecondary: '#3DA9FF', textPrimary: '#F0F5EA', textMuted: '#99A28F' } },
  sunset: { name: 'Sunset Drive', mood: 'Blaze orange · hot pink', group: 'vibrant', tokens: { bgBase: '#0E0A0F', bgElevated: '#1A131B', accentPrimary: '#FF7A3D', accentSecondary: '#FF4FA3', textPrimary: '#FAF0EE', textMuted: '#AC9AA0' } },
  ultraviolet: { name: 'Ultraviolet', mood: 'Electric purple · fuchsia', group: 'vibrant', tokens: { bgBase: '#0B0815', bgElevated: '#161025', accentPrimary: '#B87BFF', accentSecondary: '#FF5CE1', textPrimary: '#F3ECFF', textMuted: '#A096B8' } },
  tropic: { name: 'Tropic', mood: 'Spring green · mango', group: 'vibrant', tokens: { bgBase: '#070C0B', bgElevated: '#101816', accentPrimary: '#00F5A0', accentSecondary: '#FFD23F', textPrimary: '#EAF7F2', textMuted: '#8FA49C' } },
  arcade: { name: 'Arcade', mood: 'Pixel blue · coin gold', group: 'vibrant', tokens: { bgBase: '#080912', bgElevated: '#111420', accentPrimary: '#5B8CFF', accentSecondary: '#FFE03D', textPrimary: '#EEF0FF', textMuted: '#959AB5' } },
  flamingo: { name: 'Flamingo', mood: 'Flamingo pink · apricot', group: 'vibrant', tokens: { bgBase: '#0F0A0C', bgElevated: '#1B1317', accentPrimary: '#FF6B9A', accentSecondary: '#FFB547', textPrimary: '#FBEFF2', textMuted: '#AD989F' } },
  aurora: { name: 'Aurora', mood: 'Glacier aqua · violet', group: 'vibrant', tokens: { bgBase: '#080C10', bgElevated: '#10171C', accentPrimary: '#3DFFD2', accentSecondary: '#9D7CFF', textPrimary: '#E9F5F6', textMuted: '#8EA1A6' } },
  inferno: { name: 'Inferno', mood: 'Lava red · flame', group: 'vibrant', tokens: { bgBase: '#0F0909', bgElevated: '#1B1212', accentPrimary: '#FF5A45', accentSecondary: '#FFB020', textPrimary: '#FCEFEC', textMuted: '#AE9894' } },
  plasma: { name: 'Plasma', mood: 'Neon pink · electric violet', group: 'vibrant', tokens: { bgBase: '#0D0812', bgElevated: '#19101F', accentPrimary: '#FF4FF0', accentSecondary: '#8C7CFF', textPrimary: '#F8ECFB', textMuted: '#A695AE' } },
};

export const isThemeId = (v: unknown): v is ThemeId => typeof v === 'string' && Object.prototype.hasOwnProperty.call(THEMES, v);

export const CSS_VARS: Record<keyof ThemeTokens, string> = {
  bgBase: '--bg-base', bgElevated: '--bg-elevated', accentPrimary: '--accent-primary',
  accentSecondary: '--accent-secondary', textPrimary: '--text-primary', textMuted: '--text-muted',
};
export const MIN_ACCENT_CONTRAST = 4.5;
export const MIN_SECONDARY_CONTRAST = 3;
export const MIN_MUTED_CONTRAST = 4.5;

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
/** Linear sRGB-space mix: t = 0 → a, t = 1 → b. */
export function mixHex(a: string, b: string, t: number): string {
  const ra = parseHex(a) ?? { r: 0, g: 0, b: 0 };
  const rb = parseHex(b) ?? { r: 0, g: 0, b: 0 };
  return toHex({ r: ra.r + (rb.r - ra.r) * t, g: ra.g + (rb.g - ra.g) * t, b: ra.b + (rb.b - ra.b) * t });
}
export function withAlpha(hex: string, alpha: number): string {
  const rgb = parseHex(hex) ?? { r: 255, g: 255, b: 255 };
  return `rgba(${rgb.r}, ${rgb.g}, ${rgb.b}, ${Math.round(alpha * 1000) / 1000})`;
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

/** Makes six tokens safe to paint with: valid hex, readable accents and muted text. */
export function sanitizeTokens(tokens: Partial<ThemeTokens> | null | undefined): ThemeTokens {
  const pick = (k: keyof ThemeTokens) => {
    const rgb = parseHex(tokens?.[k] ?? '');
    return rgb ? toHex(rgb) : THEME_DEFAULTS[k];
  };
  const bgBase = pick('bgBase');
  const bgElevated = pick('bgElevated');
  // Check against the *lighter* of the two surfaces: that is the worst case for a light-on-dark UI.
  const surface = contrastRatio(bgElevated, '#000000') > contrastRatio(bgBase, '#000000') ? bgElevated : bgBase;
  return {
    bgBase,
    bgElevated,
    textPrimary: ensureContrast(pick('textPrimary'), surface, 7).color,
    textMuted: ensureContrast(pick('textMuted'), surface, MIN_MUTED_CONTRAST).color,
    accentPrimary: ensureContrast(pick('accentPrimary'), surface, MIN_ACCENT_CONTRAST).color,
    accentSecondary: ensureContrast(pick('accentSecondary'), surface, MIN_SECONDARY_CONTRAST).color,
  };
}

const INK = '#0A0B0D';

/** Full set of CSS custom properties for a theme. Pure — unit-testable. */
export function deriveTheme(input: ThemeTokens): Record<string, string> {
  const t = sanitizeTokens(input);
  const onAccent = contrastRatio(t.accentPrimary, INK) >= 4.5 ? INK : '#FFFFFF';
  return {
    '--bg-sunken': mixHex(t.bgBase, '#000000', 0.45),
    '--bg-base': t.bgBase,
    '--bg-elevated': t.bgElevated,
    '--bg-raised': mixHex(t.bgElevated, t.textPrimary, 0.05),
    '--bg-hover': mixHex(t.bgElevated, t.textPrimary, 0.09),
    '--bg-overlay': mixHex(t.bgElevated, t.textPrimary, 0.03),
    '--line': withAlpha(t.textPrimary, 0.08),
    '--line-strong': withAlpha(t.textPrimary, 0.15),
    '--highlight': withAlpha('#FFFFFF', 0.06),
    '--text-primary': t.textPrimary,
    '--text-muted': t.textMuted,
    '--text-faint': mixHex(t.textMuted, t.bgElevated, 0.35),
    '--accent-primary': t.accentPrimary,
    '--accent-primary-soft': withAlpha(t.accentPrimary, 0.14),
    '--accent-primary-line': withAlpha(t.accentPrimary, 0.5),
    '--accent-secondary': t.accentSecondary,
    '--accent-secondary-soft': withAlpha(t.accentSecondary, 0.16),
    '--on-accent': onAccent,
  };
}

/** Applies a theme to the document. Call before first render to avoid a flash of the default theme. */
export function applyTheme(tokens: ThemeTokens, root: HTMLElement = document.documentElement): ThemeTokens {
  const vars = deriveTheme(tokens);
  for (const [name, value] of Object.entries(vars)) root.style.setProperty(name, value);
  root.style.colorScheme = 'dark';
  if (typeof document !== 'undefined') {
    const meta = document.querySelector('meta[name="theme-color"]');
    meta?.setAttribute('content', vars['--bg-sunken']!);
  }
  return sanitizeTokens(tokens);
}
export function readCssVar(name: string, fallback: string): string {
  if (typeof document === 'undefined') return fallback;
  return getComputedStyle(document.documentElement).getPropertyValue(name).trim() || fallback;
}

/** Hue (0–360) and saturation (0–1) of a hex colour, HSL model. */
export function hueSat(hex: string): { hue: number; sat: number } {
  const rgb = parseHex(hex) ?? { r: 0, g: 0, b: 0 };
  const r = rgb.r / 255, g = rgb.g / 255, b = rgb.b / 255;
  const max = Math.max(r, g, b), min = Math.min(r, g, b), d = max - min;
  if (d === 0) return { hue: 0, sat: 0 };
  const l = (max + min) / 2;
  const sat = d / (1 - Math.abs(2 * l - 1));
  let hue = max === r ? ((g - b) / d) % 6 : max === g ? (b - r) / d + 2 : (r - g) / d + 4;
  hue *= 60;
  if (hue < 0) hue += 360;
  return { hue, sat };
}

/**
 * Knob metal that suits a palette, chosen from the primary accent's hue:
 * warm yellows → gold, oranges/reds → copper, pinks → rose gold, blues → cobalt,
 * cyans → silver, greens and purples → titanium; near-grey accents → silver.
 */
export function knobFinishForTheme(tokens: Pick<ThemeTokens, 'accentPrimary'>): KnobFinish {
  const { hue, sat } = hueSat(tokens.accentPrimary);
  if (sat < 0.4) return 'silver';
  if (hue >= 355 || hue < 38) return 'copper';
  if (hue < 72) return 'gold';
  if (hue < 170) return 'titanium';
  if (hue < 205) return 'silver';
  if (hue < 250) return 'cobalt';
  if (hue < 312) return 'titanium';
  return 'rose';
}
