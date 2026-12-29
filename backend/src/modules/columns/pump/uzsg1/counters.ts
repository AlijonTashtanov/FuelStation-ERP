/**
 * Idle-gated counter reads (the pult's 902 / 901 / dispense-count registers).
 *
 * HARD RULE (user requirement, field-verified): the 902 lifetime counter may
 * ONLY be read at CLEAN IDLE (Test → code 05 SbrosDozyNet). In any other state
 * the pump folds the armed/active dose into the registers and returns a WRONG
 * value that would poison the whole reconcile chain. So this module probes the
 * LIVE status first and refuses the read otherwise — a typed refusal, never a
 * guessed number.
 *
 * Proven read rules carried over from v1/aska02 (live-verified 2026-06-22/23):
 *   - 000011 combined (Price×1e6 + Volume, centilitres) == the pult's 902
 *     display EXACTLY. Read it FIRST — 000012 replies 0 on a cold read and
 *     only returns its real value after a prior magic read (warm-up).
 *   - 000012 Volume field alone = the true per-shift 901 (cl). Its combined
 *     value is meaningless (Price holds an unrelated currency total).
 *   - 000019 combined = alternate lifetime (~50 L below 902; whole-L).
 *   - 000014 Volume = dispense count.
 *   - Every read requires TWO CONSECUTIVE AGREEING samples (within 3 attempts)
 *     — a one-off desync/torn frame never repeats the same garbage.
 *   - Some firmware puts garbage in the Price (high) field; a combined value
 *     above any real pump lifetime (10M L) falls back to the Volume field alone.
 */
import {
  Command,
  MAGIC_READ_DISPENSE_COUNT,
  MAGIC_READ_LIFETIME_VOLUME,
  MAGIC_READ_SHIFT_TOTAL,
  MAGIC_READ_SHIFT_VOLUME,
  Op,
  StatusCode,
  magic,
} from '../../protocol/uzsg1';
import type { RegisterDumpResult } from '../pump-events';
import { clToLiters } from './dose';
import { TIMEOUT_COUNTER_MS, Uzsg1Wire } from './wire';

/** v1-compatible result shape (the bus consumes exactly these fields). */
export interface CountersResult {
  /** magic 000011 combined — the precise 902 lifetime (L). */
  shiftLiters: number | null;
  /** magic 000019 combined — alternate lifetime (L). */
  lifetimeLiters: number | null;
  /** magic 000012 Volume — the true per-shift 901 (L). */
  shiftVolumeLiters: number | null;
  /** magic 000014 — dispense count. */
  totalCount: number | null;
  error?: string;
}

/** Above any real single-pump lifetime (10,000,000 L in cl) — garbage guard. */
const SANITY_CL = 1_000_000_000;

/** 'wire-fail' = no usable reply at all (timeout/transport/garble) — as opposed
 *  to a decoded reply whose value is unusable (null). The distinction drives
 *  the dead-pump fail-fast below. */
type ReadSample = number | null | 'wire-fail';

/** One raw magic read → combined centilitre value (with the garbage-high-field
 *  fallback), or null when the reply is unusable. */
async function readOnce(wire: Uzsg1Wire, magicOp: string): Promise<ReadSample> {
  const r = await wire.exchange(Command.Magic, magicOp, '000000', TIMEOUT_COUNTER_MS);
  if (!r.ok) return 'wire-fail';
  const hi = parseInt(r.frame.price, 10);
  const lo = parseInt(r.frame.volume, 10);
  if (!Number.isFinite(hi) || !Number.isFinite(lo)) return null;
  const combined = hi * 1_000_000 + lo;
  return combined > SANITY_CL ? lo : combined;
}

/** Volume-field-only read (for 000012, whose Price field is unrelated). */
async function readVolumeOnce(wire: Uzsg1Wire, magicOp: string): Promise<ReadSample> {
  const r = await wire.exchange(Command.Magic, magicOp, '000000', TIMEOUT_COUNTER_MS);
  if (!r.ok) return 'wire-fail';
  const lo = parseInt(r.frame.volume, 10);
  return Number.isFinite(lo) ? lo : null;
}

/** Two-consecutive-agreeing-samples wrapper (max 3 attempts). Returns 'dead'
 *  after two consecutive wire failures: a dying pump would otherwise burn the
 *  full 3×1.5 s timeout on EVERY register (~20 s batch), starving the actor
 *  mailbox (frozen dashboard ticks, queued commands) behind a corpse — the
 *  silent-port detector at the poll level then declares the link lost anyway. */
async function agreed(read: () => Promise<ReadSample>): Promise<number | null | 'dead'> {
  let prev: number | null = null;
  let wireFails = 0;
  for (let attempt = 0; attempt < 3; attempt++) {
    const val = await read();
    if (val === 'wire-fail') {
      if (++wireFails >= 2) return 'dead';
      continue;
    }
    wireFails = 0;
    if (val !== null && val === prev) return val;
    prev = val;
  }
  return null;
}

/**
 * Read all counters, idle-gated. The caller (actor) must ALSO be in a
 * non-filling state; this function still probes the wire itself because a
 * keypad-armed dose may not have been observed by a poll yet.
 */
export async function readCountersIdleGated(wire: Uzsg1Wire): Promise<CountersResult> {
  const probe = await wire.exchange(Command.Test);
  if (!probe.ok || probe.frame.code !== StatusCode.SbrosDozyNet) {
    const code = probe.ok ? probe.frame.code : 'no-reply';
    return {
      shiftLiters: null,
      lifetimeLiters: null,
      shiftVolumeLiters: null,
      totalCount: null,
      error: `counters skipped: pump not at clean idle (code=${code})`,
    };
  }
  // Order matters: 000011 first (also warms up 000012 — cold reads reply 0).
  // The batch is atomic: the pump dying mid-batch aborts it immediately (fail
  // fast, bounded ~3 s instead of ~20 s of serial timeouts blocking the actor).
  const dead = (): CountersResult => ({
    shiftLiters: null,
    lifetimeLiters: null,
    shiftVolumeLiters: null,
    totalCount: null,
    error: 'counters aborted: pump stopped answering mid-read',
  });
  const reg11Cl = await agreed(() => readOnce(wire, MAGIC_READ_SHIFT_VOLUME));
  if (reg11Cl === 'dead') return dead();
  const reg12VolCl = await agreed(() => readVolumeOnce(wire, MAGIC_READ_SHIFT_TOTAL));
  if (reg12VolCl === 'dead') return dead();
  const reg19Cl = await agreed(() => readOnce(wire, MAGIC_READ_LIFETIME_VOLUME));
  if (reg19Cl === 'dead') return dead();
  const count = await agreed(() => readOnce(wire, MAGIC_READ_DISPENSE_COUNT));
  if (count === 'dead') return dead();
  // Closing re-probe: a keypad dose armed DURING the reads folds a CONSTANT
  // offset into the registers — stable across both agreeing samples, so the
  // agreement guard alone cannot catch it. The batch is only trusted if the
  // pump is STILL at clean idle after the last read.
  const confirm = await wire.exchange(Command.Test);
  if (!confirm.ok || confirm.frame.code !== StatusCode.SbrosDozyNet) {
    const code = confirm.ok ? confirm.frame.code : 'no-reply';
    return {
      shiftLiters: null,
      lifetimeLiters: null,
      shiftVolumeLiters: null,
      totalCount: null,
      error: `counters discarded: pump left clean idle during read (code=${code})`,
    };
  }
  return {
    shiftLiters: reg11Cl != null ? clToLiters(reg11Cl) : null,
    lifetimeLiters: reg19Cl != null ? clToLiters(reg19Cl) : null,
    shiftVolumeLiters: reg12VolCl != null ? clToLiters(reg12VolCl) : null,
    totalCount: count,
  };
}

/** Diagnostic register dump (admin page): raw fields of every counter magic,
 *  each read twice with a stability flag. Read-only. */
export async function dumpCounterRegisters(wire: Uzsg1Wire): Promise<RegisterDumpResult> {
  const MAGICS = [
    Op.ReadPrice,
    Op.ReadShiftVolume,
    Op.ReadShiftTotal,
    Op.ReadReg13,
    Op.ReadDispenseCount,
    Op.ReadLifetimeVolume,
  ].map(magic);
  const registers: RegisterDumpResult['registers'] = [];
  for (const m of MAGICS) {
    const reads: Array<{ price: string; volume: string } | null> = [];
    for (let i = 0; i < 2; i++) {
      const r = await wire.exchange(Command.Magic, m, '000000', TIMEOUT_COUNTER_MS);
      reads.push(r.ok ? { price: r.frame.price, volume: r.frame.volume } : null);
    }
    // Dead pump: both samples of a register unanswered → the rest will time
    // out too. Bail instead of burning 1.5 s × 2 on every remaining magic
    // (same mailbox-starvation guard as readCountersIdleGated).
    if (reads[0] === null && reads[1] === null) {
      registers.push({ magic: m, ok: false, stable: false, priceField: null, volumeField: null, combinedL: null, volumeOnlyL: null });
      break;
    }
    const [a, b] = reads;
    const hi = a ? parseInt(a.price, 10) : NaN;
    const lo = a ? parseInt(a.volume, 10) : NaN;
    registers.push({
      magic: m,
      ok: !!a,
      stable: !!a && !!b && a.price === b.price && a.volume === b.volume,
      priceField: a?.price ?? null,
      volumeField: a?.volume ?? null,
      combinedL: a && Number.isFinite(hi) && Number.isFinite(lo) ? (hi * 1_000_000 + lo) / 100 : null,
      volumeOnlyL: a && Number.isFinite(lo) ? lo / 100 : null,
    });
  }
  return { connected: true, registers };
}
