/**
 * The pump's state as ONE explicit, typed value — the replacement for v1's
 * ~10 shared mutable boolean flags (`sawFilling`, `sbrosInProgress`,
 * `pultInitiatedFill`, `previewArmed`, dose-freeze, …) that had to be
 * hand-reasoned about on every code path.
 *
 * Two ORTHOGONAL dimensions:
 *   - LinkState  — health of the wire (owned by the LinkHealthMonitor)
 *   - PumpState  — what the pump is doing (a discriminated union on `kind`)
 *
 * The FSM (`uzsg1-session.ts`) is a pure function over PumpState. Because the
 * actor processes one mailbox job at a time, transitions are serialised — the
 * concurrency races that produced the 1.0.30 duplicate sale are structurally
 * impossible, not guarded-against. (This is also why v1's `sbrosInProgress`
 * has NO v2 equivalent: an ERP sbros runs as one mailbox job, so no poll can
 * observe its intermediate wire states.)
 */

/** Live wire health. Drives the recovery ladder + link events. `lost` is not a
 *  state here — it is a terminal teardown event after which the bus replaces
 *  the driver. */
export type LinkState = 'closed' | 'connecting' | 'up' | 'degraded' | 'offline';

/** How a fill was started. Decides sale `reason` downstream: 'pult' → 'trk',
 *  'erp' → 'pos' (frozen consumer contract). 'recovered' is a fill found
 *  already retained on the tablo (e.g. after a backend restart) — it NEVER
 *  emits `completed` (its fuel is booked by the bus's 902 wire-gap reconcile,
 *  exactly like v1), unless real flow converts it to a pult session. */
export type FillSource = 'erp' | 'pult' | 'recovered';

/** The projected coarse state the dashboard/DB row understands. MUST stay
 *  these literals — the bus writes it to `fuel_columns.status` and the
 *  frontend switches on it (frozen contract). NB: v1 never actually emitted
 *  'paused' (code 04 mapped to 'idle'); kept in the type for compat. */
export type LiveState = 'idle' | 'filling' | 'paused' | 'error';

/** A single fill's identity and running totals. Immutable identity fields
 *  (`fillId`, `source`, `mode`, `priceLock`), mutable running totals.
 *  `priceLock` is the per-litre rate frozen at fill start so no later price
 *  change re-values fuel already dispensed. */
export interface FillSession {
  /** Correlation id stamped on every log line of this fill — greppable
   *  end-to-end. */
  readonly fillId: string;
  readonly source: FillSource;
  /** 'dose' = fixed litres target; 'free' = run until nozzle/Stop/safety cap. */
  readonly mode: 'dose' | 'free';
  /** Target litres for a dose fill; null for a free fill. */
  readonly targetL: number | null;
  /** Safety cap (L) so a dropped preset / free fill can't free-run forever. */
  readonly safetyCapL: number;
  /** Per-litre price (so'm) LOCKED at fill start. */
  readonly priceLock: number;
  /** Live dispensed litres (session total; for pult, across all Pusk segments). */
  liters: number;
  /** Live money = liters × priceLock. */
  amount: number;
  /** Pult multi-Pusk accumulator — the pump's live register restarts at 0 on
   *  each keypad Pusk, so finished segments fold into `baseL` and the whole
   *  session books as ONE sale. Absent for ERP fills. */
  pult?: PultAccumulator;
}

/** Tracks a keypad (pult) session across pauses/re-Pusks. */
export interface PultAccumulator {
  /** Litres of already-finished Pusk segments. */
  baseL: number;
  /** The previous segment's own litres — the restart-vs-continuation probe. */
  prevSegmentL: number;
  /** Set at re-Pusk; consumed by the first live reading after it. */
  segmentPending: boolean;
}

/**
 * The pump state machine value. Discriminated on `kind`.
 *
 * Maps from v1's flags:
 *   sawFilling            → paused | retained | (filling)
 *   sbrosInProgress       → (gone — the actor mailbox serialises whole ops)
 *   pultInitiatedFill     → fill.source === 'pult'
 *   previewArmed          → previewArmed
 *   dose-freeze / settle  → retained { complete: true } (see uzsg1-session)
 */
export type PumpState =
  // Connected, but no poll reply applied yet — pre-first-tick.
  | { kind: 'unknown' }
  // Clean idle (pump code 05, no dose). The resting state.
  | { kind: 'idle' }
  // ERP «limit yukla» — a dose is armed on the tablo for DISPLAY only (НАБОР),
  // no fill running. Reports idle to the UI; a plain-setTimeout TTL watchdog
  // in the actor auto-clears it.
  | { kind: 'previewArmed'; liters: number }
  // Operator is keying a dose on the pump's OWN pult (code 01, no ERP intent)
  // and hasn't pressed Pusk. Reports idle (phantom-НАБОР guard — the 61 L
  // incident: code-01 Volume is the ARMED dose, not dispensed fuel).
  | { kind: 'pultArming' }
  // ERP dose loaded (cmd '9' + Pusk sent) but no flow yet. `stalled=false`
  // right after startFill (reports 'filling' so the dashboard flips
  // immediately, v1 parity); `stalled=true` once the pump is seen stopped with
  // the preset retained (the 0 L stall) — reports 'idle' + doseArmed so the
  // card shows Resume/Cancel.
  | { kind: 'erpArmed'; fill: FillSession; stalled: boolean }
  // Actively dispensing.
  | { kind: 'filling'; fill: FillSession }
  // Stopped mid-fill (dispensed < target, or a free fill paused). Resumable; a
  // stop is a PAUSE not a completion.
  | { kind: 'paused'; fill: FillSession }
  // Finished/paused fill retained on the tablo awaiting Sbros. `complete` =
  // the dose ran its full target → totals are FROZEN except the settle-window
  // correction (see uzsg1-session), and a keypad re-Pusk is a replay to stop.
  // `complete: false` with source 'recovered' = a fill found on the tablo at
  // startup (books via 902 reconcile, never `completed`).
  | { kind: 'retained'; fill: FillSession; complete: boolean }
  // Pump reported Avariya (code 06).
  | { kind: 'fault'; fill: FillSession | null };

/** The initial state before the first poll reply. */
export const INITIAL_PUMP_STATE: PumpState = { kind: 'unknown' };

// ─── Derived projections (pure) ──────────────────────────────────────────────

/** The FillSession embedded in this state, if any. */
export function fillOf(s: PumpState): FillSession | null {
  switch (s.kind) {
    case 'erpArmed':
    case 'filling':
    case 'paused':
    case 'retained':
      return s.fill;
    case 'fault':
      return s.fill;
    default:
      return null;
  }
}

/** The coarse LiveState the DB row / dashboard reads — v1-faithful:
 *  actively dispensing OR freshly-armed ERP dose → 'filling' (v1 flipped the
 *  card the moment startFill ran); fault → 'error'; everything else
 *  (paused/retained/armed/preview) projects to 'idle' exactly like v1's
 *  STATE_BY_CODE did. */
export function liveStateOf(s: PumpState): LiveState {
  if (s.kind === 'filling') return 'filling';
  if (s.kind === 'erpArmed' && !s.stalled) return 'filling';
  if (s.kind === 'fault') return 'error';
  return 'idle';
}

/** Litres currently on the tablo for this state (0 when idle/armed-only). */
export function litersOf(s: PumpState): number {
  const f = fillOf(s);
  return f ? f.liters : 0;
}

/** Money currently on the tablo for this state. */
export function amountOf(s: PumpState): number {
  const f = fillOf(s);
  return f ? f.amount : 0;
}

/** True when a finished/paused fill is retained on the tablo (liters > 0, not
 *  filling) and must be Sbros'd before the shift can close. Mirrors v1's
 *  `hasFillOnTablo` exactly: `state !== 'filling' && liters > 0`. */
export function hasFillOnTablo(s: PumpState): boolean {
  return liveStateOf(s) !== 'filling' && litersOf(s) > 0;
}

/** True when an ERP transaction is live but NOTHING dispensed yet — the 0 L
 *  stall. Mirrors v1's `doseArmed`: a Pusk (ERP Resume or keypad) WOULD run
 *  it, so the card shows «Doza bor» + the modal offers Resume/Cancel instead
 *  of a plain idle that hides the order. Two shapes (bench 2026-07-19):
 *    - erpArmed{stalled}: dose loaded, flow never seen (excludes the fresh
 *      non-stalled window, which reports 'filling').
 *    - paused at 0 L: the dry-run — pump reported flow then stop, all at 0 L
 *      (valve never opened). A dose preset survives Ostanov until Sbros, and
 *      a full-tank re-Pusks the same order, so the transaction is still live.
 *  Always liters === 0, so this stays mutually exclusive with hasFillOnTablo. */
export function isDoseArmed(s: PumpState): boolean {
  if (s.kind === 'erpArmed' && s.stalled) return s.fill.mode === 'dose' && s.fill.liters === 0;
  if (s.kind === 'paused' && s.fill.source === 'erp') return s.fill.liters === 0;
  return false;
}

/** True while a pult (keypad) fill is the active/retained transaction — a pult
 *  fill can never carry an ERP order, so the bus suppresses stale order
 *  staging while one runs (mirrors v1's `isPultFill`). */
export function isPultFill(s: PumpState): boolean {
  const f = fillOf(s);
  return !!f && f.source === 'pult';
}
