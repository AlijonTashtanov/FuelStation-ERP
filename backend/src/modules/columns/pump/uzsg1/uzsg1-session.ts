/**
 * The pure UZSG-1 fill state machine: (PumpState, status reply) → next state +
 * effects. NO I/O, NO timers, NO logging calls — effects describe what the
 * actor should do. Every tricky field-proven rule lives here where it can be
 * unit-tested in isolation:
 *
 *   - phantom-НАБОР guard (code-01 Volume is the ARMED dose, not fuel)
 *   - keypad-replay guard (new flow over a COMPLETED retained dose → Ostanov)
 *   - settle-window correction (transient overshoot settles to the exact dose)
 *   - pult multi-Pusk accumulator (register restarts per Pusk → one sale)
 *   - recovered fills (found on tablo at startup → never `completed`; the
 *     bus's 902 wire-gap reconcile books their fuel)
 *   - software dose cap backstop (ERP fills only, like v1)
 *
 * Completion is emitted from EXACTLY two paths overall: the `physical Sbros
 * observed by a poll` transition here (code 05 over a live fill), and the ERP
 * `sbros()` command in the actor. The actor's mailbox serialises them.
 */
import { StatusCode } from '../../protocol/uzsg1';
import { DOSE_COMPLETE_EPSILON_L, amountFor, mlToLiters, reachedDose, roundLiters } from './dose';
import type { FillSession, PumpState } from './pump-state';

/** A validated Test-reply, decoded into numbers. */
export interface StatusReading {
  code: string;
  volumeMl: number;
  priceField: number;
}

/** Context the reducer needs from the actor (all plain values/factories). */
export interface SessionCtx {
  /** Ledger (settings) per-litre — locks pult-fill pricing. */
  ledgerPrice: number;
  /** Pump firmware per-litre (fallback when no ledger price delivered). */
  pumpPrice: number;
  /** New fill correlation id. */
  newFillId(): string;
}

export type Effect =
  | { t: 'ostanov'; why: 'replay-guard' | 'dose-cap' }
  | { t: 'completed'; liters: number; amount: number; reason: 'target' | 'pult_initiated' }
  /** An ERP transaction (armed dose or 0 L fill) was wiped EXTERNALLY (keypad
   *  Sbros) with nothing dispensed. No `completed` will ever follow, so the bus
   *  must void its staged order or the dashboard "Buyurtma" badge outlives the
   *  dose (bench 2026-07-19: 5 L order, valve never opened, pult Sbros). */
  | { t: 'orderVoid' }
  | { t: 'priceObserved'; somPerLiter: number }
  | { t: 'log'; level: 'log' | 'warn' | 'error'; msg: string };

export interface Transition {
  next: PumpState;
  effects: Effect[];
}

const isArmed = (c: string) => c === StatusCode.GotovnostKPusku;
const isFlow = (c: string) => c === StatusCode.Pusk || c === StatusCode.OstatokDozy;
const isStopped = (c: string) => c === StatusCode.Ostanov || c === StatusCode.DoPolnogoBakaOstanov;
const isIdle = (c: string) => c === StatusCode.SbrosDozyNet;
const isFault = (c: string) => c === StatusCode.Avariya;

const lockPrice = (ctx: SessionCtx) => (ctx.ledgerPrice > 0 ? ctx.ledgerPrice : ctx.pumpPrice);

function withLiters(fill: FillSession, liters: number): FillSession {
  const l = roundLiters(liters);
  return { ...fill, liters: l, amount: amountFor(l, fill.priceLock) };
}

function newPultFill(ctx: SessionCtx, initialLiters = 0): FillSession {
  return withLiters(
    {
      fillId: ctx.newFillId(),
      source: 'pult',
      mode: 'free',
      targetL: null,
      safetyCapL: 0, // pult fills have no software cap (v1 parity — operator controls)
      priceLock: lockPrice(ctx),
      liters: 0,
      amount: 0,
      pult: { baseL: 0, prevSegmentL: 0, segmentPending: false },
    },
    initialLiters,
  );
}

/** Fold a live per-segment reading (L) into the pult session total. Handles the
 *  restart-vs-continuation probe: if the FIRST reading after a re-Pusk is
 *  already at/above the previous segment, the register CONTINUED across the
 *  Pusk — drop the base (can only ever under-count, never double-count; any
 *  undercount still lands in the 902 reconcile, exactly like v1). */
function applyPultSegment(fill: FillSession, segL: number, effects: Effect[]): FillSession {
  const acc = fill.pult ?? { baseL: 0, prevSegmentL: 0, segmentPending: false, continueBaseL: 0 };
  let { baseL } = acc;
  let segmentPending = acc.segmentPending;
  if (segmentPending) {
    segmentPending = false;
    if (segL >= acc.prevSegmentL - 0.01) {
      baseL = 0;
      effects.push({ t: 'log', level: 'log', msg: 'pult live register continued across Pusk — no base offset' });
    }
  }
  const next = withLiters(fill, Math.max(0, baseL + segL));
  next.pult = { baseL, prevSegmentL: acc.prevSegmentL, segmentPending };
  return next;
}

/** Mark a pult re-Pusk: fold the finished segment into the base. Exported so
 *  the actor's ERP resume() applies the SAME fold as the keypad path — one
 *  source of truth for the accumulator rule. */
export function pultRePusk(fill: FillSession): FillSession {
  const acc = fill.pult ?? { baseL: 0, prevSegmentL: 0, segmentPending: false };
  return {
    ...fill,
    pult: {
      baseL: fill.liters,
      prevSegmentL: Math.max(0, roundLiters(fill.liters - acc.baseL)),
      segmentPending: true,
    },
  };
}

/** Live-reading update for an active fill (routes pult through the accumulator). */
function applyLiveMl(fill: FillSession, volumeMl: number, effects: Effect[]): FillSession {
  if (volumeMl <= 0) return fill; // keep the last known total (pult 000019 path feeds it)
  const segL = mlToLiters(volumeMl);
  return fill.source === 'pult' ? applyPultSegment(fill, segL, effects) : withLiters(fill, segL);
}

function completedEffect(fill: FillSession): Effect | null {
  // Recovered fills never emit `completed` — their fuel books via 902 reconcile.
  if (fill.source === 'recovered' || fill.liters <= 0) return null;
  return {
    t: 'completed',
    liters: fill.liters,
    amount: fill.amount,
    reason: fill.source === 'pult' ? 'pult_initiated' : 'target',
  };
}

/** ERP software dose-cap backstop: if the pump is STILL dispensing at/over the
 *  ordered dose (or the free-fill safety cap), stop it ourselves. */
function capEffect(fill: FillSession, effects: Effect[]): void {
  if (fill.source !== 'erp') return;
  const cap = fill.mode === 'dose' ? fill.targetL : fill.safetyCapL;
  if (cap != null && cap > 0 && fill.liters >= cap) {
    effects.push({ t: 'log', level: 'warn', msg: `dose cap reached (${fill.liters} ≥ ${cap} L) — sending Ostanov` });
    effects.push({ t: 'ostanov', why: 'dose-cap' });
  }
}

const doseDone = (fill: FillSession) =>
  fill.mode === 'dose' && fill.targetL != null && reachedDose(fill.liters, fill.targetL);

/**
 * Apply one validated status reply. The single entry point for poll replies.
 */
export function applyStatus(state: PumpState, r: StatusReading, ctx: SessionCtx): Transition {
  const effects: Effect[] = [];
  // The Price field is the per-litre price ONLY at TRUE clean idle: code 05
  // AND an empty Volume register. (In 07 it's the full-tank limit, elsewhere
  // unrelated — v1/trk-server rule.) The extra Volume gate is log-proven
  // (2026-07-19 bench "7200 → 200" + AGZS-5 production "1000" alerts): during
  // keypad interaction the pump emits fully-validated 05 frames whose Price
  // field carries the keyed DOSE (2.00 L → '000200'), not the price. The
  // actor additionally debounces (2 consecutive agreeing polls) before the
  // cache accepts a change.
  if (isIdle(r.code) && r.priceField > 0 && r.volumeMl === 0) {
    effects.push({ t: 'priceObserved', somPerLiter: r.priceField });
  }

  switch (state.kind) {
    case 'unknown':
    case 'idle': {
      if (isIdle(r.code)) return { next: { kind: 'idle' }, effects };
      if (isArmed(r.code)) {
        // Keypad НАБОР: dose armed on the pump's own pult, Pusk not pressed.
        // Volume here is the ARMED dose — never fuel (phantom-61 L guard).
        return { next: { kind: 'pultArming' }, effects };
      }
      if (isFlow(r.code)) {
        // Idle → flow with no ERP intent = keypad (pult) fill started.
        const fill = applyLiveMl(newPultFill(ctx), r.volumeMl, effects);
        effects.push({ t: 'log', level: 'log', msg: 'pult (kolonka) fill STARTED — dispensing from the pump keypad' });
        return { next: { kind: 'filling', fill }, effects };
      }
      if (isStopped(r.code)) {
        if (r.volumeMl > 0) {
          // A fill already on the tablo we never saw start (backend restart).
          const fill = withLiters(
            {
              fillId: ctx.newFillId(),
              source: 'recovered',
              mode: 'free',
              targetL: null,
              safetyCapL: 0,
              priceLock: lockPrice(ctx),
              liters: 0,
              amount: 0,
            },
            mlToLiters(r.volumeMl),
          );
          effects.push({
            t: 'log',
            level: 'warn',
            msg: `found ${fill.liters} L retained on tablo with no tracked fill — recovered (books via 902 reconcile at Sbros)`,
          });
          return { next: { kind: 'retained', fill, complete: false }, effects };
        }
        return { next: { kind: 'idle' }, effects };
      }
      if (isFault(r.code)) return { next: { kind: 'fault', fill: null }, effects };
      return { next: state, effects };
    }

    case 'pultArming': {
      if (isArmed(r.code)) return { next: state, effects }; // still keying — report idle
      if (isFlow(r.code)) {
        const fill = applyLiveMl(newPultFill(ctx), r.volumeMl, effects);
        effects.push({ t: 'log', level: 'log', msg: 'pult fill STARTED (armed dose Pusk\'d on the keypad)' });
        return { next: { kind: 'filling', fill }, effects };
      }
      // Cancelled / cleared on the keypad, or anything else → re-dispatch as idle.
      return applyStatus({ kind: 'idle' }, r, ctx);
    }

    case 'previewArmed': {
      if (isArmed(r.code)) return { next: state, effects }; // still armed — report idle
      if (isFlow(r.code)) {
        // The previewed dose was Pusk'd on the keypad — a pult fill now runs it.
        const fill = applyLiveMl(newPultFill(ctx), r.volumeMl, effects);
        effects.push({ t: 'log', level: 'log', msg: 'preview dose Pusk\'d on the keypad — tracking as pult fill' });
        return { next: { kind: 'filling', fill }, effects };
      }
      // Sbros/stop cleared the preview → re-dispatch from idle semantics.
      return applyStatus({ kind: 'idle' }, r, ctx);
    }

    case 'erpArmed': {
      if (isArmed(r.code)) return { next: state, effects }; // armed, waiting for flow
      if (isFlow(r.code)) {
        const fill = applyLiveMl(state.fill, r.volumeMl, effects);
        capEffect(fill, effects);
        return { next: { kind: 'filling', fill }, effects };
      }
      if (isStopped(r.code)) {
        if (r.volumeMl > 0) {
          // Some fuel flowed between polls, then stopped.
          const fill = applyLiveMl(state.fill, r.volumeMl, effects);
          return doseDone(fill)
            ? { next: { kind: 'retained', fill, complete: true }, effects }
            : { next: { kind: 'paused', fill }, effects };
        }
        // The 0 L stall: preset retained, nothing flowed. Card shows Resume/Cancel.
        if (!state.stalled) {
          effects.push({ t: 'log', level: 'warn', msg: 'ERP dose armed but no flow — 0 L stall (doseArmed)' });
        }
        return { next: { ...state, stalled: true }, effects };
      }
      if (isIdle(r.code)) {
        // Keypad Sbros cancelled the armed dose. Nothing flowed → no sale.
        effects.push({ t: 'log', level: 'log', msg: 'armed ERP dose cleared externally (keypad Sbros) — no fuel dispensed' });
        effects.push({ t: 'orderVoid' });
        return { next: { kind: 'idle' }, effects };
      }
      if (isFault(r.code)) return { next: { kind: 'fault', fill: state.fill }, effects };
      return { next: state, effects };
    }

    case 'filling': {
      if (isFlow(r.code)) {
        const fill = applyLiveMl(state.fill, r.volumeMl, effects);
        capEffect(fill, effects);
        return { next: { kind: 'filling', fill }, effects };
      }
      if (isArmed(r.code)) return { next: state, effects }; // transient 01 — Volume is the dose, ignore
      if (isStopped(r.code)) {
        const fill = applyLiveMl(state.fill, r.volumeMl, effects);
        if (doseDone(fill)) {
          return { next: { kind: 'retained', fill, complete: true }, effects };
        }
        return { next: { kind: 'paused', fill }, effects };
      }
      if (isIdle(r.code)) {
        // Sbros observed straight from flow (keypad Sbros mid-fill).
        const done = completedEffect(state.fill);
        if (done) {
          effects.push({
            t: 'log',
            level: 'log',
            msg: `SBROS — fill complete ${state.fill.liters} L / ${state.fill.amount} so'm (physical)`,
          });
          effects.push(done);
        } else if (state.fill.source === 'erp') {
          // 0 L ERP fill wiped by a keypad Sbros — no sale follows; void the order.
          effects.push({ t: 'log', level: 'log', msg: 'ERP fill cleared externally at 0 L (keypad Sbros) — order void' });
          effects.push({ t: 'orderVoid' });
        }
        return { next: { kind: 'idle' }, effects };
      }
      if (isFault(r.code)) {
        effects.push({ t: 'log', level: 'error', msg: `pump AVARIYA (code 06) mid-fill at ${state.fill.liters} L` });
        return { next: { kind: 'fault', fill: state.fill }, effects };
      }
      return { next: state, effects };
    }

    case 'paused': {
      if (isFlow(r.code)) {
        // Resumed (ERP resume() or keypad Pusk — continuation of the SAME
        // transaction, v1-parity). NB 2026-07-19: a "book the paused segment
        // and start a new session" policy was tried here to fix the missed
        // keypad-Sbros window (two customers merging) and UNDONE the same day
        // after real-bench regressions — this transition must not change
        // again without a joint realbench session (see V2-PLAN.md).
        let fill = state.fill;
        if (fill.source === 'pult') {
          fill = pultRePusk(fill);
          effects.push({ t: 'log', level: 'log', msg: `pult fill RESUMED (carrying ${fill.liters} L from earlier segments)` });
        }
        fill = applyLiveMl(fill, r.volumeMl, effects);
        capEffect(fill, effects);
        return { next: { kind: 'filling', fill }, effects };
      }
      if (isStopped(r.code)) {
        const fill = applyLiveMl(state.fill, r.volumeMl, effects);
        return doseDone(fill)
          ? { next: { kind: 'retained', fill, complete: true }, effects }
          : { next: { kind: 'paused', fill }, effects };
      }
      if (isIdle(r.code)) {
        // Physical Sbros of the paused fill — the ERP completion point for
        // keypad flows (ERP sbros() finalises in the actor instead).
        const done = completedEffect(state.fill);
        if (done) {
          effects.push({
            t: 'log',
            level: 'log',
            msg: `SBROS — fill complete ${state.fill.liters} L / ${state.fill.amount} so'm (physical)`,
          });
          effects.push(done);
        } else if (state.fill.source === 'erp') {
          // Dry-run (0 L, doseArmed) wiped by a keypad Sbros — void the order.
          effects.push({ t: 'log', level: 'log', msg: 'ERP fill cleared externally at 0 L (keypad Sbros) — order void' });
          effects.push({ t: 'orderVoid' });
        }
        return { next: { kind: 'idle' }, effects };
      }
      if (isArmed(r.code)) return { next: state, effects };
      if (isFault(r.code)) return { next: { kind: 'fault', fill: state.fill }, effects };
      return { next: state, effects };
    }

    case 'retained': {
      const { fill, complete } = state;
      if (isFlow(r.code)) {
        if (complete) {
          // Keypad Pusk RE-RUNNING a completed retained dose — the stale-dose
          // replay. Stop it; keep the frozen totals so «Saqlash va Sbros»
          // books the true litres, not the replay's restarted counter.
          // Re-fires every poll until the Ostanov lands (v1 parity).
          effects.push({
            t: 'log',
            level: 'warn',
            msg: `keypad Pusk re-started the COMPLETED ${fill.liters} L dose — sending Ostanov (replay guard)`,
          });
          effects.push({ t: 'ostanov', why: 'replay-guard' });
          return { next: state, effects };
        }
        // Recovered fill continued on the keypad → convert to a pult session
        // (base = what was on the tablo; probe decides restart vs continue).
        // v1-parity — see the paused-branch note (2026-07-19 undo).
        const pultFill: FillSession = {
          ...fill,
          source: 'pult',
          priceLock: lockPrice(ctx),
          pult: { baseL: fill.liters, prevSegmentL: fill.liters, segmentPending: true },
        };
        const next = applyLiveMl(pultFill, r.volumeMl, effects);
        effects.push({ t: 'log', level: 'log', msg: 'recovered fill continued from keypad — tracking as pult session' });
        return { next: { kind: 'filling', fill: next }, effects };
      }
      if (isStopped(r.code)) {
        if (complete) {
          // FROZEN — but accept a reading that is itself in the dose-complete
          // range: the pump's two-stage deceleration momentarily overshoots
          // (2.03 for a 2.00 dose) then settles to the exact dose. A replay's
          // restarted counter (near 0) fails this check and stays blocked.
          const rawL = mlToLiters(r.volumeMl);
          if (fill.targetL != null && rawL >= fill.targetL - DOSE_COMPLETE_EPSILON_L) {
            return { next: { kind: 'retained', fill: withLiters(fill, rawL), complete }, effects };
          }
          return { next: state, effects };
        }
        return { next: { kind: 'retained', fill: applyLiveMl(fill, r.volumeMl, effects), complete }, effects };
      }
      if (isIdle(r.code)) {
        const done = completedEffect(fill);
        if (done) {
          effects.push({
            t: 'log',
            level: 'log',
            msg: `SBROS — fill complete ${fill.liters} L / ${fill.amount} so'm (physical)`,
          });
          effects.push(done);
        } else if (fill.source === 'recovered') {
          effects.push({ t: 'log', level: 'log', msg: 'recovered fill cleared — 902 wire-gap reconcile books the fuel' });
        }
        return { next: { kind: 'idle' }, effects };
      }
      if (isFault(r.code)) return { next: { kind: 'fault', fill }, effects };
      return { next: state, effects };
    }

    case 'fault': {
      if (isFault(r.code)) return { next: state, effects };
      effects.push({ t: 'log', level: 'log', msg: `pump left AVARIYA (code ${r.code})` });
      // Route out of fault as if from the underlying situation.
      const base: PumpState = state.fill ? { kind: 'paused', fill: state.fill } : { kind: 'idle' };
      const t = applyStatus(base, r, ctx);
      return { next: t.next, effects: [...effects, ...t.effects] };
    }
  }
}

/** Fold a pult live-register reading (magic 000019 during Pusk, millilitres)
 *  into a filling pult session. Actor calls this between polls. */
export function applyPultLive(state: PumpState, ml: number): Transition {
  const effects: Effect[] = [];
  if (state.kind !== 'filling' || state.fill.source !== 'pult') return { next: state, effects };
  if (!Number.isFinite(ml) || ml < 0) return { next: state, effects };
  const fill = applyPultSegment(state.fill, mlToLiters(ml), effects);
  return { next: { kind: 'filling', fill }, effects };
}
