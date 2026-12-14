import { useEffect, useRef } from 'react';
import { useUiStore } from '../../state/ui.store';

export interface CanvasSurface {
  ctx: CanvasRenderingContext2D;
  width: number;
  height: number;
  dpr: number;
}

/**
 * Keeps a canvas' backing store matched to its CSS size × devicePixelRatio and
 * hands the draw callback a context already scaled to CSS pixels.
 */
export function useCanvasSurface() {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const surface = useRef<CanvasSurface | null>(null);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    const resize = () => {
      const dpr = Math.min(3, window.devicePixelRatio || 1);
      // Layout size, not getBoundingClientRect: the stage's fit-scale transform would shrink the backing
      // store (e.g. on the first frame after the mini player), and a transform change never fires the ResizeObserver.
      const w = Math.max(1, canvas.clientWidth);
      const h = Math.max(1, canvas.clientHeight);
      if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) {
        canvas.width = Math.round(w * dpr);
        canvas.height = Math.round(h * dpr);
      }
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      surface.current = { ctx, width: w, height: h, dpr };
    };

    resize();
    const ro = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(resize) : null;
    ro?.observe(canvas);
    return () => ro?.disconnect();
  }, []);

  return { canvasRef, surface };
}

export interface ThemeColors {
  base: string;
  elevated: string;
  primary: string;
  secondary: string;
  text: string;
  muted: string;
  line: string;
  danger: string;
  warn: string;
}

let cachedColors: ThemeColors | null = null;
let subscribed = false;

/** Live theme colours for canvas drawing (cached until theme changes). */
export function themeColors(): ThemeColors {
  if (!subscribed) {
    subscribed = true;
    useUiStore.subscribe((s, prev) => {
      if (s.theme !== prev.theme) cachedColors = null;
    });
  }
  if (cachedColors) return cachedColors;
  const cs = getComputedStyle(document.documentElement);
  const v = (n: string, f: string) => cs.getPropertyValue(n).trim() || f;
  cachedColors = {
    base: v('--bg-base', '#0B0C0F'),
    elevated: v('--bg-elevated', '#14161B'),
    primary: v('--accent-primary', '#22D3EE'),
    secondary: v('--accent-secondary', '#8B7CF6'),
    text: v('--text-primary', '#ECEEF3'),
    muted: v('--text-muted', '#8E95A3'),
    line: v('--line', 'rgba(236, 238, 243, 0.08)'),
    danger: v('--danger', '#FF4D6A'),
    warn: v('--warn', '#FFC857'),
  };
  return cachedColors;
}
