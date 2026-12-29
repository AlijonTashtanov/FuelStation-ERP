import { useLayoutEffect, useRef, type CSSProperties } from 'react';

/** Linear ramp length — slightly LONGER than the tick interval, so the value is
 *  still climbing when the next tick lands: one continuous count-up rather than
 *  "ease in → settle → jump" (an ease-out decelerated before each tick and read
 *  as a stutter). The small trailing lag is the price of smoothness. */
const RAMP_MS = 1100;
/** ~30 fps. A counting number reads as smooth at 30; 60 only doubles the paint
 *  cost on the GPU-less kiosk monoblock. */
const FRAME_MS = 33;
/** Fixed-width digits: a changing digit repaints the text only, without
 *  re-laying out the card around it. */
const NUM_STYLE: CSSProperties = { fontVariantNumeric: 'tabular-nums' };

/**
 * Live count-up for HIGH-frequency values (pump ticks): eases toward each new
 * `value`, retargeting from the number currently on screen instead of restarting
 * from zero. For slow-changing figures (totals/KPIs) use AnimatedNumber instead.
 *
 * Ramps ONLY on increases and snaps on a decrease/reset: a fuel or money readout
 * must never visibly count *down* — Sbros clears it at once. Honors
 * prefers-reduced-motion (sets instantly).
 *
 * The ramp writes the span's text directly — no React state per frame — and
 * skips the write when the formatted string is unchanged. Ticks arrive faster
 * than RAMP_MS, so the ramp runs for the whole fill; a 60 fps React re-render
 * per number per filling column was the window's main CPU cost on the kiosk.
 */
export default function LiveNumber({
  value,
  format,
}: {
  value: number;
  format: (n: number) => string;
}) {
  const el = useRef<HTMLSpanElement>(null);
  const shown = useRef(value); // the number on screen
  const text = useRef<string | null>(null); // the string on screen
  const fmt = useRef(format);
  fmt.current = format;

  useLayoutEffect(() => {
    const write = (v: number) => {
      shown.current = v;
      const s = fmt.current(v);
      if (s !== text.current && el.current) {
        el.current.textContent = s;
        text.current = s;
      }
    };
    const from = shown.current;
    const to = value;
    const reduced = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches === true;
    // Snap on reset/decrease, on the first render (no text yet) and on no-op.
    if (reduced || text.current === null || to <= from) {
      write(to);
      return;
    }
    let raf = 0;
    let start = 0;
    let last = 0;
    const step = (now: number) => {
      if (!start) start = now;
      const p = Math.min((now - start) / RAMP_MS, 1);
      if (p === 1 || now - last >= FRAME_MS) {
        last = now;
        write(from + (to - from) * p); // linear ramp — continuous count-up
      }
      if (p < 1) raf = requestAnimationFrame(step);
    };
    raf = requestAnimationFrame(step);
    return () => cancelAnimationFrame(raf);
  }, [value]);

  return <span ref={el} style={NUM_STYLE} />;
}
