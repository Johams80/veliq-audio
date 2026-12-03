/**
 * Single source of truth for every brand string and mark.
 * No component may hardcode the product name, tagline, or logo geometry.
 */
export const BRAND = {
  name: 'VELIQ',
  pronunciation: 'VEL-ik',
  tagline: 'Hear Every Detail.',
  /** Mark rendered inline (SVG path data in a 64×64 viewBox). */
  mark: {
    viewBox: '0 0 64 64',
    chevron: 'M14 18 L32 48 L50 18',
    dot: { cx: 32, cy: 18, r: 4 },
  },
  faviconPath: '/veliq-mark.svg',
} as const;

export type Brand = typeof BRAND;
