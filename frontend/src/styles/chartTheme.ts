import { useUIStore } from '@/store/ui';

/* Shared brand palette + theme-aware chart styling for recharts. Colours are
   concrete hex (resolved from the theme, not CSS vars) because recharts writes
   them onto SVG presentation attributes, where var() would not resolve. */

export const CHART_BRAND = {
  blue: '#3b82f6',
  blueLight: '#37b6ff',
  amber: '#f59e0b',
  amberLight: '#ffb547',
  green: '#10b981',
  red: '#ef4444',
  violet: '#8b5cf6',
  cyan: '#06b6d4',
  indigo: '#6366f1',
};

/* Compact number formatter for chart labels/axis ticks — turns long sums into
   short, readable figures (22000000 → "22M", 1500 → "1.5K"). Use on YAxis
   ticks and pie slice labels so totals stay legible; keep tooltips full-precision
   so the exact value is still one hover away. */
const compactFmt = new Intl.NumberFormat('en-US', { notation: 'compact', maximumFractionDigits: 1 });

/** Format a number compactly (e.g. 22M, 1.5K). Non-finite input → "0". */
export function compactNumber(value: unknown): string {
  const n = Number(value);
  return Number.isFinite(n) ? compactFmt.format(n) : '0';
}

/** Ordered categorical palette (brand-first) for pies / multi-series. */
export const CHART_COLORS = [
  CHART_BRAND.blue,
  CHART_BRAND.amber,
  CHART_BRAND.green,
  CHART_BRAND.red,
  CHART_BRAND.violet,
  CHART_BRAND.cyan,
  CHART_BRAND.indigo,
];

export interface ChartTheme {
  dark: boolean;
  grid: string;
  axis: string;
  tick: string;
  tooltip: {
    background: string;
    border: string;
    borderRadius: number;
    color: string;
    boxShadow: string;
  };
  /** Slice/segment separators (same as the card surface). */
  surface: string;
}

function build(dark: boolean): ChartTheme {
  return {
    dark,
    grid: dark ? 'rgba(255,255,255,0.08)' : 'rgba(15,23,42,0.07)',
    axis: dark ? '#334155' : '#cbd5e1',
    tick: dark ? '#94a3b8' : '#64748b',
    tooltip: {
      background: dark ? '#111722' : '#ffffff',
      border: dark ? '1px solid #293548' : '1px solid #e2e8f0',
      borderRadius: 10,
      color: dark ? '#e2e8f0' : '#0f172a',
      boxShadow: dark
        ? '0 10px 28px -10px rgba(0,0,0,0.65)'
        : '0 8px 20px -8px rgba(15,23,42,0.18)',
    },
    surface: dark ? '#111722' : '#ffffff',
  };
}

/** Reactively returns chart styling for the current app theme. Reads the UI
    store (no DOM observers) — flips instantly when the user toggles theme. */
export function useChartTheme(): ChartTheme {
  const theme = useUIStore((s) => s.theme);
  return build(theme === 'dark');
}
