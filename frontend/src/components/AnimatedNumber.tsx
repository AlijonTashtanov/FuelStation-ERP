import { useEffect, useRef, useState } from 'react';

/* Lightweight count-up. A single requestAnimationFrame ramp that eases to the
   target and then STOPS — no timers, no loops left running, no new deps. It is
   meant for slow-changing figures (totals, KPIs); do NOT point it at a value
   that updates many times a second (e.g. live pump ticks) — restarting the
   ramp each change would churn the CPU. Honours prefers-reduced-motion. */

const REDUCED =
  typeof window !== 'undefined' &&
  typeof window.matchMedia === 'function' &&
  window.matchMedia('(prefers-reduced-motion: reduce)').matches;

interface Props {
  value: number;
  /** Render the (possibly fractional, mid-ramp) number to a string. */
  format?: (n: number) => string;
  /** Ramp length in ms. 0 disables the animation. */
  duration?: number;
  className?: string;
}

export default function AnimatedNumber({
  value,
  format = (n) => Math.round(n).toLocaleString(),
  duration = 600,
  className,
}: Props) {
  const [display, setDisplay] = useState(value);
  const displayRef = useRef(value);
  const rafRef = useRef<number | null>(null);

  useEffect(() => {
    if (REDUCED || duration <= 0) {
      displayRef.current = value;
      setDisplay(value);
      return;
    }
    const from = displayRef.current;
    const to = value;
    if (from === to) return;

    let start = 0;
    const ease = (t: number) => 1 - Math.pow(1 - t, 3); // easeOutCubic
    const tick = (ts: number) => {
      if (!start) start = ts;
      const p = Math.min(1, (ts - start) / duration);
      const cur = from + (to - from) * ease(p);
      displayRef.current = cur;
      setDisplay(cur);
      if (p < 1) {
        rafRef.current = requestAnimationFrame(tick);
      } else {
        displayRef.current = to;
        setDisplay(to);
        rafRef.current = null;
      }
    };
    rafRef.current = requestAnimationFrame(tick);
    return () => {
      if (rafRef.current) cancelAnimationFrame(rafRef.current);
      rafRef.current = null;
    };
  }, [value, duration]);

  return <span className={className}>{format(display)}</span>;
}
