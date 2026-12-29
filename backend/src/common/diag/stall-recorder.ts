/**
 * Event-loop stall recorder — log only, edge only. The backend is one thread: when something synchronous
 * runs long (a DB write, a file read, …) the pump drivers' keepalives and request deadlines stand still
 * with it (dongle-pump-driver.ts: the dongle drops the session after 3 s of host silence). Stations stall
 * 1–7 s several times a day (asaka 2026-11-08..10: 26 stalls, the longest 7.5 s) and nothing names the
 * cause — disk, Defender and single slow queries were ruled out from outside. This names it from inside:
 * a heartbeat measures how late it fires; a lag ≥ `reportMs` is logged together with the last breadcrumbs,
 * i.e. what was about to run when the loop stopped (the SQL statement a query runner was executing, the
 * HTTP request being handled). Changes no behaviour; one `warn` line per stall.
 */
const RING = 8;
const trail: Array<{ at: number; what: string }> = [];

/** Note what is about to run (cheap: an array push, nothing is formatted until a stall is reported). */
export function breadcrumb(what: string): void {
  trail.push({ at: Date.now(), what });
  if (trail.length > RING) trail.shift();
}

/** Start the heartbeat; returns the stop function. */
export function startStallMonitor(log: { warn(msg: string): void }, periodMs = 250, reportMs = 1000): () => void {
  let expected = Date.now() + periodMs;
  const timer = setInterval(() => {
    const now = Date.now();
    const lag = now - expected;
    expected = now + periodMs;
    if (lag < reportMs) return;
    // The stall began somewhere inside the previous period, so its length is lag … lag + periodMs.
    const crumbs = trail.length ? trail.map((c) => `${c.what} (${now - c.at} ms ago)`).join(' | ') : '—';
    log.warn(`event loop stalled ${lag}–${lag + periodMs} ms; last: ${crumbs}`);
  }, periodMs);
  timer.unref?.();
  return () => clearInterval(timer);
}
