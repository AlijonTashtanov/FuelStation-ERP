import { amountFor, litersForSum } from '../pump/units';
import { BadRequestException, BeforeApplicationShutdown, forwardRef, Inject, Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { In, IsNull } from 'typeorm';
import { FuelColumn } from '../column.entity';
import { ColumnDeviceEvent } from '../column-device-event.entity';
import { TenantDb } from '../../../common/tenant/tenant-db';
import { runWithTenant } from '../../../common/tenant/tenant-context';
import { createPumpDriver, type ButtonMode, type IPumpDriver, type OperatorDose, type SetPriceResult } from '../pump';
import { CODE_NAMES, StatusCode } from '../pump/status-codes';
import { isLpgDevicePort } from '../pump/pump-driver.factory';
import { RealtimeGateway } from '../../realtime/realtime.gateway';
import { SettingsService } from '../../settings/settings.service';
import { DEFAULT_PAYMENT_METHODS, type DefaultPaymentMethod } from '../../settings/settings.entity';
import { FuelService } from '../../fuel/fuel.service';
import { SalesService } from '../../sales/sales.service';
import type { PaymentLine } from '../../sales/sale.entity';
import { ShiftsService } from '../../shifts/shifts.service';
import { LicenseService } from '../../license/license.service';
import { AlertsService } from '../../alerts/alerts.service';
import { effectiveFillialId, runWithFillial, fillialWhere } from '../../fillials/fillial-context';

/** Benzin ERP: which pump on a port a maintenance call means. A DART port is
 *  shared by several nozzles, so the port alone no longer names one pump. */
export interface PortTarget {
  protocol?: 'dart' | null;
  address?: number | null;
}

export interface ColumnSetPriceResult extends SetPriceResult {
  columnId: string;
  comPort: string;
}

/** A fill the station booked by itself, kept on the dashboard card until somebody has
 *  seen it. Display only: it is not on the tablo, the sale is already written. */
interface LastFill {
  liters: number;
  amount: number;
  at: string;
}

/** v1.3 / v1.5 per-column device features for GET /columns (listDoseFeatures). */
type DoseFeatures = {
  operatorDose: OperatorDose | null;
  /** Locked for the terminal, nozzle lifted, no ERP order. */
  needsOrder: boolean;
  /** The last fill, booked by itself and still to be seen on the card. */
  lastFill: LastFill | null;
  sumDoseSupported: boolean;
  shiftCounterSupported: boolean;
  shiftCounter: { liters: number; at: string } | null;
};

interface Active {
  /** Which tenant DB this column lives in (column ids aren't unique across tenants). */
  tenantDb: string;
  /** Bare column id (the map is keyed by `${tenantDb}::${columnId}`). */
  columnId: string;
  /** Display number (№) — for operator-facing messages (close-shift alerts). */
  columnNumber: number;
  driver: IPumpDriver;
  shiftId: string | null;
  operatorId: string | null;
  operatorName: string | null;
  /** null = no ERP order staged it (the dialog then shows the station's default). */
  paymentMethod: 'cash' | 'card' | 'click' | 'payme' | 'oson' | 'humo' | 'transfer' | 'debt' | null;
  /** Optional split-payment breakdown staged for this fill (non-corporate),
   *  applied at Sbros when the sale is recorded. Null = single `paymentMethod`. */
  payments?: PaymentLine[] | null;
  clientId?: string | null;
  vehiclePlate?: string | null;
  pricePerLiter: number;
  /** Staging GENERATION counter — bumped by every startFilling() that stages a
   *  new order. The completed-handler snapshots it at entry (synchronously,
   *  inside the driver's emit) and skips its tail cleanup when a NEWER staging
   *  exists, so a previous fill's async completion can never wipe the next
   *  order's freshly staged metadata (the silent-skip / 30 L incident). */
  fillSeq: number;
  /** The ORDER target staged by startFilling(): the litres the operator asked
   *  for, so the dashboard card can show "ordered 10 L · summa" while the modal
   *  is closed. null + fullFill=true → a "To'liq quyish" order (no target).
   *  Both clear at completion (Sbros) so an idle column shows no stale order. */
  litersTarget?: number | null;
  fullFill?: boolean;
  /** The attribution submitted with ONE «Saqlash va Sbros», held only for the
   *  duration of that call and read by the completed-handler. A PULT-started fill
   *  has no ERP staging, so the handler books it as a bare 'card' sale with no
   *  client — which silently threw away everything the operator had just entered
   *  for a pult fill they finalised from the modal (reported 2026-08-01: litr +
   *  summa landed, tender stayed 'card', client/plate/split lost). The request's
   *  OWN fields are kept here rather than read back off `a.*`, so a stale value
   *  left by an earlier ERP fill can never be grafted onto a pult sale. Consumed
   *  synchronously inside driver.sbros() (the 'completed' emit is sync) and cleared
   *  in its `finally`, so it can never leak onto a later pump-side Sbros. */
  sbrosPatch?: {
    paymentMethod?: 'cash' | 'card' | 'click' | 'payme' | 'oson' | 'humo' | 'transfer' | 'debt';
    clientId?: string | null;
    vehiclePlate?: string | null;
    payments?: PaymentLine[] | null;
  } | null;
  /** Set only for the duration of an AUTO-Sbros call (AutoSbrosService), the same way as
   *  `sbrosPatch`: the completed-handler snapshots it so the 'completed' payload says the
   *  station saved this fill by itself after N minutes (one toast, marked "avto"). */
  autoSbrosMinutes?: number | null;
}

@Injectable()
export class ColumnsBusService implements OnModuleInit, BeforeApplicationShutdown {
  private readonly log = new Logger(ColumnsBusService.name);
  private drivers = new Map<string, Active>();
  /** Columns whose "not connected" was already logged — avoids reconnect spam. */
  private failedColumns = new Set<string>();
  /** Columns (by dkey) that disconnected and haven't been reconciled since. On
   *  the first CLEAN idle after they reconnect, an auto wire-gap reconcile runs
   *  so fuel dispensed during the outage is recovered immediately — without
   *  waiting for the next Sbros or shift close. Cleared once that reconcile
   *  fires (or is attempted). */
  /** dkey → when the outage began (the first arming wins) — printed by the reconnect
   *  reconcile as "column lost since", the fact a shift-boundary trace needs. */
  private pendingReconcile = new Map<string, Date>();
  /** Per-column FIFO of pending DB writes — guarantees order and prevents
   *  parallel updates on the same row from racing. */
  private writeQueues = new Map<string, Promise<unknown>>();
  /** In-flight 'completed' handler promises, keyed by dkey. The trust-read
   *  inside the handler retries over several seconds now, so anything that must
   *  observe the recorded sale (shift close reconcile) awaits these instead of
   *  napping a fixed second. */
  private completionsInFlight = new Map<string, Set<Promise<unknown>>>();
  /** dkey → the last self-booked fill (see LastFill). Here, not on the driver entry: it
   *  must survive a cable blip. */
  private lastFills = new Map<string, LastFill>();
  /** dkeys inside an operator's own «Sbros» — he has the figures in front of him. */
  private operatorSbros = new Set<string>();
  /** > 0 while closeShiftAll() runs — AutoSbrosService stands back during a shift close. */
  private shiftCloseDepth = 0;
  /** v1.5 (hybrid pult bridge): the pult's 901 (shift litres) as last read, per dkey — the Columns
   *  page shows it instead of asking the pult again; forgotten when a fill completes (the counter
   *  grew), on disconnect / loss, and after a close-shift that asked for the reset. Display only. */
  private shiftCounters = new Map<string, { liters: number; at: string }>();
  /** Per-column FIFO for 'completed' handler EXECUTION (the async part). Two
   *  near-simultaneous completions would otherwise run their handlers
   *  concurrently and BOTH read the pre-insert `lastSale902` anchor — which
   *  makes the duplicate-completion 902 guard a timing lottery instead of a
   *  guarantee (in the 1.0.30 incident 131 of 132 duplicate pairs happened to
   *  see the advanced anchor only because the first insert beat the second
   *  handler's gap query by luck). Chaining makes the second handler always
   *  observe the first one's inserted sale. The staging snapshot stays
   *  synchronous inside the emit (RC-A) — only the DB/wire part queues. */
  private completionChain = new Map<string, Promise<unknown>>();

  /** Track a 'completed' handler's promise for awaitCompletions(). */
  private trackCompletion(key: string, p: Promise<unknown>) {
    let set = this.completionsInFlight.get(key);
    if (!set) {
      set = new Set();
      this.completionsInFlight.set(key, set);
    }
    const guarded = p.catch(() => undefined);
    set.add(guarded);
    void guarded.finally(() => set!.delete(guarded));
  }

  /** Bounded wait for the acting tenant's in-flight 'completed' handlers — the
   *  shift close calls this before its reconcile so a final fill's Sale insert
   *  (triggered by closeShiftAll's Sbros on the force path) can never still be
   *  mid-flight when the residuals are computed (double-count guard). */
  async awaitCompletions(timeoutMs = 8000): Promise<void> {
    const prefix = `${this.actingDb()}::`;
    const pending: Promise<unknown>[] = [];
    for (const [key, set] of this.completionsInFlight) {
      if (key.startsWith(prefix)) pending.push(...set);
    }
    if (pending.length === 0) return;
    await Promise.race([
      Promise.allSettled(pending),
      new Promise<void>((r) => setTimeout(r, timeoutMs)),
    ]);
  }

  /** Per-column price-mismatch alert state (dashboard toast when the pump's
   *  own price drifts from the settings price). Throttled: emit on transition to
   *  mismatched, re-emit at most every 5 min while it persists. Keyed by dkey. */
  private priceCheck = new Map<string, { at: number; mismatched: boolean; emittedAt: number }>();

  /** Composite map key: tenant DB + column id. Resolved from the current ALS
   *  tenant — set by the request middleware, or by the runWithTenant() wrap
   *  around each driver event handler / sweep. */
  private dkey(columnId: string): string {
    return `${this.tdb.currentDbName()}::${columnId}`;
  }

  /** The acting tenant DB for the current (request or wrapped) context. */
  private actingDb(): string {
    return this.tdb.currentDbName();
  }

  /** Drivers belonging to the acting tenant — for the bulk *All operations so
   *  one tenant's admin never touches another tenant's pumps. */
  private tenantDrivers(): Array<[string, Active]> {
    const db = this.actingDb();
    return [...this.drivers.entries()].filter(([, a]) => a.tenantDb === db);
  }

  // ───────────────────────────────────────────────────────────────────────────
  // Simulated (demo) tenants
  // ───────────────────────────────────────────────────────────────────────────
  // A tenant listed in SIMULATED_TENANTS runs against an in-memory virtual pump
  // (SimulatedPumpDriver) instead of a serial port / station agent — no real
  // hardware, but the entire fill flow (dose/limit, ticks, completion, sale,
  // 902 reconcile) is exercised against the tenant's real DB. Configured purely
  // here via env, so the central tenants table (admin/CEO panels) is untouched.
  // Entries may be a slug ("demo") or a full dbName ("demo_azs_erp").
  private readonly simulatedDbSet: Set<string> = new Set(
    (process.env.SIMULATED_TENANTS || '')
      .split(',')
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean)
      .map((s) => (s.endsWith('_azs_erp') ? s : `${s}_azs_erp`)),
  );
  /** Litres/second the virtual pump dispenses (demo pacing). */
  private readonly simFillLps: number = Number(process.env.SIMULATED_FILL_LPS || 3) || 3;

  /** True when `tenantDb` is a simulated (demo) tenant. */
  private isSimulatedDb(tenantDb: string): boolean {
    return this.simulatedDbSet.has(tenantDb.toLowerCase());
  }

  /** dbNames of every configured simulated tenant. */
  private simulatedDbs(): string[] {
    return [...this.simulatedDbSet];
  }

  /** Synthetic serial ports for a simulated tenant's column-setup UI (there is
   *  no agent / real ports to enumerate). */
  private simulatedPorts(): { path: string; desc?: string }[] {
    return [1, 2, 3, 4].map((n) => ({ path: `SIM${n}`, desc: `Simulyator port ${n}` }));
  }

  /** Append a DB write to the column's write queue (keyed per tenant+column). */
  private runWrite(columnId: string, fn: () => Promise<unknown>): Promise<unknown> {
    const key = this.dkey(columnId);
    const prev = this.writeQueues.get(key) ?? Promise.resolve();
    const next = prev.catch(() => undefined).then(fn);
    this.writeQueues.set(key, next);
    return next;
  }

  /** Move the column's 902 baseline (lastLifetimeCounterL) to `value`. This is
   *  the "902 as of the last fuel ERP has accounted for" — stamped after every
   *  recorded fill and after every reconnect reconcile, so the NEXT offline gap
   *  is measured from here. */
  private stamp902(columnId: string, value: number) {
    // Never move the baseline to a non-positive value: a 0 here is the firmware's
    // Sbros-settle artifact, and stamping it poisoned every later reconcile
    // (readTrustedCounter now rejects 0s, this is defense in depth). A genuine
    // new-board baseline is set by the explicit board-replaced flow, not here.
    if (!(Number(value) > 0)) {
      this.log.warn(`stamp902 column ${columnId}: refused non-positive baseline ${value}`);
      return Promise.resolve();
    }
    return this.runWrite(columnId, () =>
      this.repo.update({ id: columnId }, { lastLifetimeCounterL: value, lastLifetimeCounterAt: new Date() }),
    );
  }

  /** Compute the unrecorded offline gap at a clean-idle 902 reading, anchored on
   *  the LAST recorded sale's 902. Formula:
   *      gap = current902 − lastSale902 − (litres of sales inserted strictly
   *            AFTER that row, by id) − fillL
   *  "After" is INSERTION order (id), NOT a soldAt window: every Sbros reconcile
   *  writes a lost+transaction pair within one datetime(0) second, so a
   *  `soldAt >= anchor` window double-counted the pre-anchor lost sibling as
   *  "recorded after" and under-reported the NEXT gap by exactly the lost volume
   *  (negative gap → real offline fuel silently skipped — reconcile appeared to
   *  "work once, then stop").
   *  `fillL` is the fill being recorded in the SAME Sbros (0 for a pure reconcile
   *  pass). `anchor` is null only on a column with no prior 902-bearing sale and
   *  no baseline → first reading, nothing to reconcile. */
  private async anchoredGap(
    columnId: string,
    current902: number,
    fillL = 0,
  ): Promise<{ gap: number; anchor: number; recordedAfter: number; anchorSaleId?: string; anchorAt?: string } | null> {
    const col = await this.repo.findOne({ where: { id: columnId } });
    const last = await this.sales.lastSale902(columnId, col?.counterFromSaleId).catch(() => null);
    let anchor: number | null = null;
    let recordedAfter = 0;
    if (last) {
      anchor = last.l902;
      // Litres of sales inserted strictly after the anchor row (e.g. a later
      // sale whose own 902 read failed, so it couldn't be the anchor itself).
      recordedAfter = await this.sales.litersAfterSaleForColumn(columnId, last.id).catch(() => 0);
    } else {
      anchor = col?.lastLifetimeCounterL != null ? Number(col.lastLifetimeCounterL) : null;
    }
    if (anchor == null) return null;
    const gap = +(current902 - anchor - recordedAfter - fillL).toFixed(3);
    return { gap, anchor, recordedAfter, anchorSaleId: last?.id, anchorAt: last?.soldAt };
  }

  /** `YYYY-MM-DD HH:mm:ss` in local time for a log line (a Date or an SQL string). */
  private static stamp(d: Date | string | null | undefined): string {
    if (!d) return '?';
    const x = new Date(d);
    if (Number.isNaN(x.getTime())) return String(d);
    const p = (n: number) => String(n).padStart(2, '0');
    return `${x.getFullYear()}-${p(x.getMonth() + 1)}-${p(x.getDate())} ${p(x.getHours())}:${p(x.getMinutes())}:${p(x.getSeconds())}`;
  }

  /** SILENT auto-book ceiling on a per-column reconcile gap (L) — final
   *  design 2026-07-19 (user, after a live 106 L shift-close gap was silently
   *  dropped at the old 100 L cap): gaps up to 1000 L book automatically as
   *  'lost' sales on the MID-SHIFT paths (per-Sbros anchoredGap, reconnect
   *  auto-reconcile) — the routine POS-blip case. BIGGER gaps are deliberately
   *  NOT booked silently: they stay visible as the shift-close modal's "Farq"
   *  (computed from the shift-open snapshot, so skipping here never loses the
   *  evidence) and book IN FULL at the close action — a human has the number
   *  in front of them at that moment (recordLostSale atShiftClose=true).
   *  The structural ceiling for ANY booking is COUNTER_MAX_ADVANCE_L: a
   *  counter read jumping further than that is rejected outright. */
  private static readonly GAP_SANITY_CAP_L = 1000;
  /** Centilitre rounding slack — ignore sub-0.1 L "gaps". */
  private static readonly GAP_EPSILON_L = 0.1;

  /** Max litres the lifetime counter can plausibly advance between two
   *  consecutive TRUSTED reads. A jump beyond this is the UZSG-1
   *  wrong-memory-slot firmware quirk (we've observed 800 000+ L reads —
   *  orders of magnitude away), NOT real fuel — the read is rejected so it
   *  never lands on a sale row or the reconcile baseline. Sized as 2× the
   *  silent auto-book cap (same ratio as the original 100/500 pair): it MUST
   *  exceed GAP_SANITY_CAP_L or the auto-band's upper edge becomes unreadable
   *  and never books. NB the shift open/close snapshots read RAW (not via
   *  this gate), so the close-time "Farq" booking works for gaps of ANY size
   *  regardless of this value — beyond it a gap merely loses the early
   *  reconnect-time alert and dashboard-902 freshness until the shift close. */
  private static readonly COUNTER_MAX_ADVANCE_L = 2000;

  /** Read the pump's lifetime counter (902) and return it ONLY if trustworthy:
   *   (a) STABLE — the same value repeats across a few quick reads (a wrong-slot
   *       garbage read rarely repeats identically), and
   *   (b) PLAUSIBLE — not implausibly far ABOVE the last known-good value
   *       (`lastLifetimeSeen` high-water / `lastLifetimeCounterL` baseline).
   *
   *  Returns null when the counter can't be trusted. Callers MUST treat null as
   *  "unknown" and NEITHER stamp the baseline NOR store it on a sale — this is
   *  what stops ONE firmware garbage read from poisoning every future reconcile
   *  (and the Sales-table audit counter) for the column. A genuine board-swap (a
   *  STABLE lower value) is intentionally allowed through, so checkDeviceIntegrity
   *  can journal it and reconcile can re-baseline to the new board. */
  private async readTrustedCounter(
    columnId: string,
    driver: { readCounters: () => Promise<{ shiftLiters: number | null; lifetimeLiters: number | null }> },
  ): Promise<number | null> {
    // Known-good floor, fetched FIRST — needed to reject the Sbros-settle 0s
    // during sampling (below), not just at the end.
    const col = await this.repo.findOne({ where: { id: columnId } });
    const anchor = Math.max(
      col?.lastLifetimeSeen != null ? Number(col.lastLifetimeSeen) : 0,
      col?.lastLifetimeCounterL != null ? Number(col.lastLifetimeCounterL) : 0,
    );
    const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

    for (let round = 0; round < 3; round++) {
      if (round > 0) await sleep(400);
      const samples: number[] = [];
      let sawSettleZero = false;
      // Set when a NEW fill started while we were sampling (operator at the
      // pult: keypad Pusk right after Sbros). Samples ALREADY in hand stay
      // valid — each one was confirmed at clean idle by the batch's own code-05
      // probe + re-probe (counters.ts) — so TWO or more of them are evaluated
      // below as usual (the same agreeing-pair bar as a normal round); only
      // FURTHER sampling/rounds stop (the register is no longer a clean-idle
      // 902). Discarding them was the Sales-table "902 = —" cause on keypad
      // Sbros→Pusk (bench 2026-09-30: 23 of 24 "—" rows); a single sample is
      // still not trusted — the row keeps a NULL 902 and the Sales list derives
      // one at read time from the measured neighbours (sales/sales902.ts), nothing
      // is ever written back.
      let fillStarted = false;
      for (let i = 0; i < 3; i++) {
        // Spread the samples over ~750 ms instead of back-to-back: the firmware's
        // post-Sbros settle window (during which the counter register reads 0)
        // lasts a couple of seconds — three instant reads all land inside it and
        // a garbage 0 masquerades as "stable". Spaced reads escape the window.
        if (i > 0) await sleep(250 * i);
        if ((driver as any).state === 'filling') {
          fillStarted = true;
          this.log.warn(
            `readTrustedCounter column ${col?.number ?? columnId}: fill started mid-read — ` +
              (samples.length >= 2 ? `using the ${samples.length} confirmed samples in hand` : 'aborted'),
          );
          break;
        }
        try {
          const r = await driver.readCounters();
          const v = r.shiftLiters ?? r.lifetimeLiters;
          if (v == null || !Number.isFinite(Number(v))) continue;
          const n = Number(v);
          // With a positive known-good anchor an EXACT 0 is never a real
          // counter position — it's the settle-window artifact that poisoned
          // the reconcile anchors (30 L / 21 L incidents). Treat as a failed
          // sample. (A genuine board swap is a small-but-nonzero stable value,
          // and re-baselining goes through the explicit board-replaced flow.)
          if (n === 0 && anchor > 0) {
            sawSettleZero = true;
            continue;
          }
          samples.push(n);
        } catch {
          // transient read failure — keep sampling
        }
      }
      // Fewer than two confirmed samples and no clean-idle read possible any
      // more: give up (never trust a lone batch) — see the note above.
      if (fillStarted && samples.length < 2) return null;
      if (samples.length === 0) {
        if (sawSettleZero) {
          this.log.warn(
            `readTrustedCounter column ${col?.number ?? columnId}: settle-window 0 reads (anchor=${anchor}) — retrying`,
          );
        }
        continue; // next round (or give up after the last)
      }
      // Require agreement: a garbage read is unlikely to repeat. With a single
      // successful read we can't cross-check stability, so fall back to it — the
      // plausibility gate below still guards the catastrophic (800 000 L) case.
      samples.sort((a, b) => a - b);
      const median = samples[Math.floor(samples.length / 2)];
      const agreeing = samples.filter((v) => Math.abs(v - median) <= 0.5);
      if (samples.length >= 2 && agreeing.length < 2) {
        this.log.warn(`readTrustedCounter column ${columnId}: unstable samples [${samples.join(', ')}] — retrying`);
        if (fillStarted) return null;
        continue;
      }
      const value = +(agreeing.reduce((s, v) => s + v, 0) / agreeing.length).toFixed(3);
      // Plausibility vs the last known-good floor. Reject only implausible UPWARD
      // jumps (the firmware quirk); a stable lower value is a real board swap and
      // is left for checkDeviceIntegrity + reconcile to handle.
      if (anchor > 0 && value > anchor + ColumnsBusService.COUNTER_MAX_ADVANCE_L) {
        this.log.warn(
          `readTrustedCounter column ${col?.number ?? columnId}: implausible counter ${value} L ` +
            `(> ${ColumnsBusService.COUNTER_MAX_ADVANCE_L} L above known-good ${anchor}) — firmware quirk, retrying`,
        );
        if (fillStarted) return null;
        continue;
      }
      return value;
    }
    return null;
  }

  /** Record fuel dispensed while ERP was disconnected as a 'lost' Sale, attached
   *  to the current open shift's on-duty operator. `counter902` is the 902 value
   *  stamped on the row (the lifetime AT the point this gap ends). Returns the
   *  sale id, or null when there's nothing to record (no shift / capped / tiny).
   *  Caller is responsible for advancing the baseline afterwards. */
  private async recordLostSale(
    columnId: string,
    columnNumber: number,
    gap: number,
    counter902: number,
    shiftOverride?: { id: string; operatorId: string; operatorName: string },
    /** true ONLY from applyShiftReconcile (shift close/handover): the operator
     *  has the "Farq" in front of them in the close modal, so the gap books in
     *  full — the silent 1000 L cap applies to unattended mid-shift paths. */
    atShiftClose = false,
  ): Promise<string | number | null> {
    if (gap <= ColumnsBusService.GAP_EPSILON_L) return null;
    if (!atShiftClose && gap > ColumnsBusService.GAP_SANITY_CAP_L) {
      // error level ON PURPOSE (the edge→Telegram relay forwards only errors —
      // the 106 L bench case hid behind a warn): not a loss, a DEFERRAL — the
      // shift-close farq is computed from the shift-open snapshot, so this
      // exact fuel resurfaces there and books at the close action.
      this.log.error(
        `column ${columnNumber}: offline gap ${gap} L exceeds the ${ColumnsBusService.GAP_SANITY_CAP_L} L ` +
          `silent auto-book cap (counter=${counter902}) — deferred to the SHIFT CLOSE, where it books as ` +
          `the visible "Farq". Verify the pump against the till meanwhile.`,
      );
      return null;
    }
    const shift = shiftOverride ?? (await this.shifts.getCurrentOpenShift().catch(() => null));
    if (!shift) {
      this.log.warn(`column ${columnNumber}: +${gap} L offline gap but no open shift — skipped`);
      return null;
    }
    const ppl = await this.priceFor(columnId);
    const g = +gap.toFixed(3);
    const sale = await this.sales.recordCompletedFill({
      columnId,
      columnNumber,
      shiftId: shift.id,
      operatorId: shift.operatorId,
      operatorName: shift.operatorName,
      clientId: null,
      vehiclePlate: null,
      // Recovered fuel takes the station's default tender (Settings →
      // «Standart to'lov turi»; owner decisions 2026-07-08 and 2026-12-29) — that
      // tender's expected total then includes it, and the day's comparison
      // surfaces any uncharged fuel directly. 'lost' rows stay payment-editable
      // even after the shift closes (SalesService.updatePayment) so a row that
      // turns out uncharged/fraudulent can still be reclassified.
      paymentMethod: await this.defaultTender(),
      liters: g,
      amount: Math.round(g * ppl),
      pricePerLiter: ppl,
      reason: 'lost',
      lifetimeCounterL: counter902,
    });
    this.log.log(`column ${columnNumber}: +${g} L recovered as 'lost' (offline window), 902=${counter902}`);
    return (sale as any)?.id ?? null;
  }

  // ───────────────────────────────────────────────────────────────────────────
  // Device-event journal — anti-tamper (board-swap detection)
  // ───────────────────────────────────────────────────────────────────────────
  // The 902 (lifetime) counter is monotonic on genuine hardware. We keep a
  // high-water mark (`fuel_columns.lastLifetimeSeen`) of the largest 902 ever
  // observed at clean idle. A reading meaningfully BELOW it can only mean the
  // board (and its counter) was swapped — so we journal a CRITICAL `counter_drop`
  // event, which blocks fills until an admin reviews it or records a legitimate
  // board replacement.

  /** Below this many litres a backward 902 move is treated as firmware rounding
   *  noise (the centilitre and whole-litre lifetime registers differ by up to ~1 L),
   *  not a real drop. */
  private static readonly COUNTER_DROP_THRESHOLD_L = 1.5;

  /** Maintain the 902 high-water mark and raise a `counter_drop` event when the
   *  live reading falls below it. Called on every clean-idle 902 read (fill
   *  completion + dashboard counter poll). Best-effort: never throws, so a
   *  journaling hiccup can't break sale recording. `current902` may be null when
   *  the counter read failed — nothing to check then. */
  private async checkDeviceIntegrity(columnId: string, columnNumber: number, current902: number | null) {
    try {
      if (current902 == null || !Number.isFinite(current902)) return;
      // An EXACT 0 is the firmware's Sbros-settle artifact, not evidence of a
      // board swap. Without this guard a single 0 read (e.g. from the raw
      // dashboard-poll path, which bypasses readTrustedCounter) re-baselined
      // the high-water mark to 0 AND minted a phantom counter_drop event —
      // part of the anchor-poison cascade behind the 30 L / 21 L losses.
      if (current902 <= 0) return;
      const col = await this.repo.findOne({ where: { id: columnId } });
      if (!col) return;
      const seen = col.lastLifetimeSeen != null ? Number(col.lastLifetimeSeen) : null;
      const baseline = col.lastLifetimeCounterL != null ? Number(col.lastLifetimeCounterL) : null;

      // Guard the high-water mark against firmware wrong-slot garbage: an
      // implausible upward jump is NOT a real new high — ignore it so the
      // known-good anchor (which readTrustedCounter relies on) can never be
      // poisoned to a phantom value by a dashboard poll or a completion read.
      const anchor = Math.max(seen ?? 0, baseline ?? 0);
      if (anchor > 0 && current902 > anchor + ColumnsBusService.COUNTER_MAX_ADVANCE_L) {
        this.log.warn(
          `column ${columnNumber}: ignoring implausible counter ${current902} L ` +
            `(> ${ColumnsBusService.COUNTER_MAX_ADVANCE_L} L above known-good ${anchor}) — high-water not advanced`,
        );
        return;
      }

      // First observation, or a new high — just advance the high-water mark.
      if (seen == null || current902 >= seen - ColumnsBusService.COUNTER_DROP_THRESHOLD_L) {
        if (seen == null || current902 > seen) {
          await this.repo.update(
            { id: columnId },
            { lastLifetimeSeen: current902, lastLifetimeSeenAt: new Date() },
          );
        }
        return;
      }

      // current902 is meaningfully BELOW the high-water mark → the lifetime
      // counter changed identity (board likely swapped). NON-BLOCKING: log a
      // 'warn' device event for the audit journal, stamped with the shift /
      // operator / last-sale active at this moment so it can be traced. Then
      // track from the new board's value. Dedupe via an already-open event.
      const delta = +(current902 - seen).toFixed(3); // negative
      const open = await this.cdeRepo.findOne({
        where: { columnId, type: 'counter_drop', resolvedAt: IsNull() },
        order: { createdAt: 'DESC' },
      });
      if (!open) {
        const shift = await this.shifts.getCurrentOpenShift().catch(() => null);
        const saleId = await this.sales.lastSaleId(columnId).catch(() => null);
        const detail =
          `902 hisoblagich pasaydi: ${seen.toFixed(3)} L → ${current902.toFixed(3)} L ` +
          `(Δ ${delta} L). Plata almashtirilgan bo'lishi mumkin.`;
        const event = await this.cdeRepo.save(
          this.cdeRepo.create({
            columnId,
            columnNumber,
            shiftId: shift?.id ?? null,
            operatorId: shift?.operatorId ?? null,
            operatorName: shift?.operatorName ?? null,
            saleId,
            type: 'counter_drop',
            severity: 'warn',
            lifetimeBefore: seen,
            lifetimeAfter: current902,
            deltaL: delta,
            detail,
            resolvedAt: null,
          }),
        );
        this.log.warn(`column ${columnNumber}: counter_drop ${seen} → ${current902} L (Δ ${delta}) — new board period`);
        this.realtime.emitColumn(columnId, 'device-event', {
          columnId,
          columnNumber,
          eventId: event.id,
          type: 'counter_drop',
          severity: 'warn',
          detail,
        });
      }
      // Re-baseline the high-water mark to the new board's value so we don't
      // re-flag every poll.
      await this.repo.update(
        { id: columnId },
        { lastLifetimeSeen: current902, lastLifetimeSeenAt: new Date() },
      );
    } catch (e: any) {
      // Anti-tamper journaling must never break the calling flow.
      this.log.warn(`checkDeviceIntegrity column ${columnNumber}: ${e.message}`);
    }
  }

  /** Device-event journal for the admin UI. Returns newest-first; optionally
   *  scoped to one column and/or to unresolved events only. Plain array (the
   *  Columns page filters client-side). */
  async listDeviceEvents(opts: { columnId?: string; unresolvedOnly?: boolean }): Promise<ColumnDeviceEvent[]> {
    const where: Record<string, unknown> = {};
    if (opts.columnId) where.columnId = opts.columnId;
    if (opts.unresolvedOnly) where.resolvedAt = IsNull();
    return this.cdeRepo.find({
      where,
      order: { createdAt: 'DESC' },
      take: 200,
    });
  }

  /** Mark a device event reviewed/resolved by an admin. A resolved CRITICAL
   *  event no longer blocks fills. */
  async resolveDeviceEvent(id: string, userId: string, userName: string, note?: string) {
    const event = await this.cdeRepo.findOne({ where: { id } });
    if (!event) throw new BadRequestException('Hodisa topilmadi');
    if (!event.resolvedAt) {
      event.resolvedAt = new Date();
      event.resolvedById = userId ?? null;
      event.resolvedByName = userName ?? null;
      if (note) event.note = note;
      await this.cdeRepo.save(event);
      this.realtime.emitColumn(event.columnId, 'device-event', {
        columnId: event.columnId,
        columnNumber: event.columnNumber,
        eventId: event.id,
        resolved: true,
      });
    }
    return event;
  }

  /** Record a LEGITIMATE board replacement. Re-baselines the 902 anchors to the
   *  new board's live counter (so the old high-water mark no longer flags a
   *  drop), resolves any open `counter_drop` for the column, updates the manual
   *  device-identity fields, and journals an informational `board_replaced` row.
   *  `id` is the COLUMN id. */
  async replaceBoard(
    id: string,
    dto: { serialNumber?: string; firmwareVersion?: string; deviceSealNo?: string; note?: string },
    userId: string,
    userName: string,
  ) {
    const col = await this.repo.findOne({ where: { id } });
    if (!col) throw new BadRequestException('Kolonka topilmadi');

    // Read the new board's live 902 to use as the fresh baseline. If the column
    // isn't connected, fall back to the existing sales-reconcile baseline so we
    // don't zero the anchors on a transient read failure.
    let newBaseline: number | null = null;
    const a = this.drivers.get(this.dkey(id));
    if (a && (a.driver as any).state !== 'filling') {
      try {
        const r = await a.driver.readCounters();
        newBaseline = r.shiftLiters ?? r.lifetimeLiters ?? null;
      } catch {
        // read failed — fall through to the baseline fallback below
      }
    }
    if (newBaseline == null) {
      newBaseline = col.lastLifetimeCounterL != null ? Number(col.lastLifetimeCounterL) : null;
    }

    const oldSeen = col.lastLifetimeSeen != null ? Number(col.lastLifetimeSeen) : null;
    const now = new Date();
    await this.repo.update(
      { id },
      {
        ...(dto.serialNumber !== undefined ? { serialNumber: dto.serialNumber || null } : {}),
        ...(dto.firmwareVersion !== undefined ? { firmwareVersion: dto.firmwareVersion || null } : {}),
        ...(dto.deviceSealNo !== undefined ? { deviceSealNo: dto.deviceSealNo || null } : {}),
        installedAt: now,
        lastLifetimeSeen: newBaseline,
        lastLifetimeSeenAt: now,
        lastLifetimeCounterL: newBaseline,
        lastLifetimeCounterAt: now,
      },
    );

    // Resolve every open counter_drop for this column — the swap is accounted for.
    const open = await this.cdeRepo.find({
      where: { columnId: id, type: 'counter_drop', resolvedAt: IsNull() },
    });
    for (const ev of open) {
      ev.resolvedAt = now;
      ev.resolvedById = userId ?? null;
      ev.resolvedByName = userName ?? null;
      ev.note = dto.note ? `Plata almashtirildi: ${dto.note}` : 'Plata almashtirildi (qonuniy)';
    }
    if (open.length) await this.cdeRepo.save(open);

    // Journal the replacement itself (informational, pre-resolved — it's a record).
    const detail =
      `Plata almashtirildi${dto.serialNumber ? ` (S/N ${dto.serialNumber})` : ''}. ` +
      `902 anchor ${oldSeen ?? '—'} L → ${newBaseline ?? '—'} L.`;
    const shift = await this.shifts.getCurrentOpenShift().catch(() => null);
    const saleId = await this.sales.lastSaleId(id).catch(() => null);
    const event = await this.cdeRepo.save(
      this.cdeRepo.create({
        columnId: id,
        columnNumber: col.number,
        shiftId: shift?.id ?? null,
        operatorId: shift?.operatorId ?? null,
        operatorName: shift?.operatorName ?? null,
        saleId,
        type: 'board_replaced',
        severity: 'info',
        lifetimeBefore: oldSeen,
        lifetimeAfter: newBaseline,
        deltaL: oldSeen != null && newBaseline != null ? +(newBaseline - oldSeen).toFixed(3) : null,
        detail,
        resolvedAt: now,
        resolvedById: userId ?? null,
        resolvedByName: userName ?? null,
        note: dto.note ?? null,
      }),
    );
    this.log.log(`column ${col.number}: board replaced — 902 anchor re-baselined to ${newBaseline} L, ${open.length} drop(s) resolved`);
    this.realtime.emitColumn(id, 'device-event', {
      columnId: id,
      columnNumber: col.number,
      eventId: event.id,
      type: 'board_replaced',
      resolved: true,
    });
    return { ok: true, columnId: id, newBaseline, resolvedDrops: open.length, event };
  }

  /** Columns page: the row's address / port now leads to ANOTHER nozzle. Everything known
   *  of the old nozzle's 902 stops counting here — measured against the new counter it
   *  booked the difference of the two as 'lost' fuel, or had the new one refused as
   *  implausible (a station, 2027-01-01). The new reading is taken by adoptCounter(),
   *  once the nozzle answers. Call with the old driver closed. */
  async startCounterAnew(before: FuelColumn, now: FuelColumn, user: { id: string; name: string }): Promise<void> {
    const id = String(before.id);
    const last = await this.sales.lastSale902(id, before.counterFromSaleId).catch(() => null);
    const old = last?.l902 ?? (before.lastLifetimeCounterL != null ? Number(before.lastLifetimeCounterL) : null);
    this.pendingReconcile.delete(this.dkey(id));
    await this.runWrite(id, async () =>
      this.repo.update(
        { id },
        {
          counterFromSaleId: await this.sales.maxSaleId(id),
          lastLifetimeCounterL: null,
          lastLifetimeCounterAt: null,
          lastLifetimeSeen: null,
          lastLifetimeSeenAt: null,
        },
      ),
    );
    const shift = await this.shifts.getCurrentOpenShift().catch(() => null);
    if (shift) await this.shifts.setOpenCounter(shift.id, id, null);
    const where = (c: FuelColumn) => `${c.comPort || '—'} / ${c.deviceAddress}`;
    await this.cdeRepo.save(
      this.cdeRepo.create({
        columnId: id,
        columnNumber: before.number,
        shiftId: shift?.id ?? null,
        operatorId: shift?.operatorId ?? null,
        operatorName: shift?.operatorName ?? null,
        saleId: last?.id ?? null,
        type: 'board_replaced',
        severity: 'info',
        lifetimeBefore: old,
        lifetimeAfter: null, // adoptCounter() fills it in
        detail: `Boshqa pistolet ulandi: ${where(before)} → ${where(now)}. 902: ${old ?? '—'} L → hali o'qilmadi.`,
        resolvedAt: new Date(),
        resolvedById: user.id ?? null,
        resolvedByName: user.name ?? null,
      }),
    );
    this.log.warn(`column ${before.number}: now another nozzle (${where(before)} → ${where(now)}) by ${user.name}, old 902 ${old ?? '—'}`);
  }

  private adopting = new Set<string>();

  /** The other half of startCounterAnew(): read the new nozzle's 902 at clean idle, make it
   *  the baseline, and re-base the open shift so that what it sold so far stays equal to
   *  its counter Δ. Runs on every connect; a row that waits for nothing returns at once. */
  private async adoptCounter(columnId: string): Promise<void> {
    const key = this.dkey(columnId);
    if (this.adopting.has(key)) return;
    this.adopting.add(key);
    try {
      for (let i = 0; i < 40; i++) {
        const col = await this.repo.findOne({ where: { id: columnId } });
        if (col?.counterFromSaleId == null) return;
        const event = await this.cdeRepo.findOne({
          where: { columnId, type: 'board_replaced', lifetimeAfter: IsNull() },
          order: { id: 'DESC' },
        });
        const shift = await this.shifts.getCurrentOpenShift().catch(() => null);
        const noOpen = !!shift && (await this.shifts.get(shift.id))?.pultCountersAtOpen?.[columnId] == null;
        if (!event && !noOpen) return;
        if (i > 0) await new Promise((r) => setTimeout(r, 1500));
        const a = this.drivers.get(key);
        if (!a) return; // gone again — the next connect comes back here
        const busy = () => this.hasUnfinishedFill(columnId) || this.saleBookingInFlight(columnId);
        if (busy()) continue;
        const current = await this.readTrustedCounter(columnId, a.driver);
        if (current == null || busy() || this.drivers.get(key) !== a) continue;
        if (col.lastLifetimeCounterL == null) await this.stamp902(columnId, current);
        if (shift && noOpen) {
          const sold = Number((await this.sales.litersByColumnForShift(shift.id))[columnId] ?? 0);
          await this.shifts.setOpenCounter(shift.id, columnId, +(current - sold).toFixed(3));
        }
        if (event) {
          event.lifetimeAfter = current;
          event.deltaL = event.lifetimeBefore != null ? +(current - Number(event.lifetimeBefore)).toFixed(3) : null;
          event.detail = (event.detail ?? '').replace("hali o'qilmadi", `${current} L`);
          await this.cdeRepo.save(event);
          if (shift && event.resolvedById) {
            await this.shifts.addComment(shift.id, event.resolvedById, `№${col.number}: ${event.detail}`);
          }
        }
        this.log.log(`column ${col.number}: counts from the new nozzle's 902 = ${current} L`);
        return;
      }
    } finally {
      this.adopting.delete(key);
    }
  }

  /**
   * Shift-level reconciliation — the source of truth for "did all dispensed fuel
   * get recorded?". Per column it compares the 902 (lifetime) ADVANCE since the
   * shift opened against every Sale recorded for the shift:
   *
   *   dispensed = current902 − pultCountersAtOpen[col]
   *   recorded  = Σ sales.liters (this shift, this column, ALL reasons)
   *   diff      = dispensed − recorded     // unaccounted fuel
   *
   * `current` overrides the live 902 read (the close path passes its close-time
   * snapshot). Pure read — records nothing. The diff is what `applyShiftReconcile`
   * inserts so open-902↔close-902 matches Sales 100%.
   */
  async reconcileShiftDiff(
    shiftId: string,
    current?: Record<string, number>,
  ): Promise<{
    perColumn: Array<{
      columnId: string;
      columnNumber: number;
      open902: number | null;
      current902: number | null;
      dispensed: number | null;
      recorded: number;
      recordedAmount: number;
      diff: number | null;
      fuelCode: string | null;
      pricePerLiter: number | null;
    }>;
    totalDispensed: number;
    totalRecorded: number;
    totalRecordedAmount: number;
    totalDiff: number;
  }> {
    const shift = await this.shifts.get(shiftId);
    const open = (shift?.pultCountersAtOpen ?? {}) as Record<string, number>;
    const cur =
      current ??
      (shift?.status === 'closed'
        ? ((shift.pultCountersAtClose ?? {}) as Record<string, number>)
        : await this.snapshotLifetimeCounters().catch(() => ({}) as Record<string, number>));
    const recordedByCol = await this.sales.litersByColumnForShift(shiftId).catch(() => ({}));
    // Money per column = Σ recorded sale amounts (each locked at its sale-time
    // price), so a mid-shift price/L change never distorts it — see
    // SalesService.amountByColumnForShift.
    const amountByCol = await this.sales.amountByColumnForShift(shiftId).catch(() => ({}));
    const cols = await this.repo.find({ where: { active: true } });
    const numById = new Map(cols.map((c) => [c.id, c.number]));
    // Fallback pump-number source: when `fuel_columns` is empty (cloud tenant DB —
    // columns are edge-local hardware config and never sync), numById can't resolve
    // and every row renders as №0. The shift's own sales carry a denormalized
    // columnNumber, so use that as a backstop. `||` (not `??`) so a 0 also defers.
    const salesNumById = await this.sales
      .columnNumbersForShift(shiftId)
      .catch(() => ({}) as Record<string, number>);
    const colNum = (id: string): number => numById.get(id) || salesNumById[id] || 0;
    // Benzin ERP: each nozzle's product and the price its 902 Δ is valued at —
    // that product's close price on a closed shift, else the live one. Both null
    // for a nozzle with no fuel type (and on the cloud, which has no nozzle
    // rows): the client then falls back to the shift's legacy single price.
    const closePrices = new Map(
      (shift?.status === 'closed' ? (shift.pricesAtClose ?? []) : []).map((x) => [x.fuelCode, Number(x.pricePerLiter)]),
    );
    const fuelOf = async (id: string): Promise<{ fuelCode: string | null; pricePerLiter: number | null }> => {
      const ctx = await this.fuel.contextForColumn(id).catch(() => null);
      if (!ctx?.fuelCode) return { fuelCode: null, pricePerLiter: null };
      return { fuelCode: ctx.fuelCode, pricePerLiter: closePrices.get(ctx.fuelCode) ?? ctx.pricePerLiter };
    };

    const perColumn: Array<{
      columnId: string;
      columnNumber: number;
      open902: number | null;
      current902: number | null;
      dispensed: number | null;
      recorded: number;
      recordedAmount: number;
      diff: number | null;
      fuelCode: string | null;
      pricePerLiter: number | null;
    }> = [];
    let totalDispensed = 0;
    let totalRecorded = 0;
    let totalRecordedAmount = 0;
    let totalDiff = 0;
    // Iterate the columns captured at shift-open (those with a baseline). A
    // column that didn't have an open snapshot can't be reconciled by delta — it is
    // listed all the same when it sold, or its money is missing from the total.
    for (const id of new Set([...Object.keys(open), ...Object.keys(recordedByCol).filter((k) => numById.has(k))])) {
      const o = Number(open[id] ?? NaN);
      const c = current ? Number(cur[id] ?? NaN) : Number(cur[id] ?? NaN);
      const recorded = +Number(recordedByCol[id] ?? 0).toFixed(3);
      const recordedAmount = Math.round(Number(amountByCol[id] ?? 0));
      totalRecordedAmount += recordedAmount;
      const fuel = await fuelOf(id);
      if (!Number.isFinite(o) || !Number.isFinite(c)) {
        perColumn.push({
          columnId: id,
          columnNumber: colNum(id),
          open902: Number.isFinite(o) ? o : null,
          current902: Number.isFinite(c) ? c : null,
          dispensed: null,
          recorded,
          recordedAmount,
          diff: null,
          ...fuel,
        });
        continue;
      }
      const dispensed = +(c - o).toFixed(3);
      const diff = +(dispensed - recorded).toFixed(3);
      perColumn.push({
        columnId: id,
        columnNumber: colNum(id),
        open902: o,
        current902: c,
        dispensed,
        recorded,
        recordedAmount,
        diff,
        ...fuel,
      });
      totalDispensed += dispensed;
      totalRecorded += recorded;
      totalDiff += diff;
    }
    return {
      perColumn,
      totalDispensed: +totalDispensed.toFixed(3),
      totalRecorded: +totalRecorded.toFixed(3),
      totalRecordedAmount,
      totalDiff: +totalDiff.toFixed(3),
    };
  }

  /**
   * Apply the shift-level reconciliation at close: for every column whose 902
   * advance exceeds its recorded Sales, insert a 'lost' Sale for the residual so
   * Sales total == 902 dispensed exactly. `current` is the close-time 902
   * snapshot. Attributes to the shift's on-duty operator. Returns total litres
   * reconciled.
   */
  async applyShiftReconcile(
    shiftId: string,
    current: Record<string, number>,
  ): Promise<{ reconciled: number; perColumn: any[] }> {
    const shift = await this.shifts.get(shiftId);
    if (!shift) return { reconciled: 0, perColumn: [] };
    const operator = {
      id: shift.currentOperatorId ?? shift.openedById,
      operatorId: shift.currentOperatorId ?? shift.openedById,
      operatorName: shift.currentOperatorName ?? shift.openedByName,
    };
    const diff = await this.reconcileShiftDiff(shiftId, current);
    let reconciled = 0;
    for (const col of diff.perColumn) {
      if (col.diff != null && col.diff > ColumnsBusService.GAP_EPSILON_L && col.current902 != null) {
        const id = await this.recordLostSale(
          col.columnId,
          col.columnNumber,
          col.diff,
          col.current902,
          {
            id: shift.id,
            operatorId: operator.operatorId,
            operatorName: operator.operatorName,
          },
          // Shift close/handover: the operator sees this exact residual as the
          // modal's "Farq" — book it IN FULL (no silent cap; the read-trust
          // gate remains the structural ceiling).
          true,
        ).catch((e) => {
          this.log.warn(`shift reconcile column ${col.columnNumber}: ${e.message}`);
          return null;
        });
        if (id != null) {
          reconciled += col.diff;
          this.realtime.emitColumn(col.columnId, 'lost', {
            columnId: col.columnId,
            columnNumber: col.columnNumber,
            liters: col.diff,
            saleId: id,
          });
        }
      }
    }
    return { reconciled: +reconciled.toFixed(3), perColumn: diff.perColumn };
  }

  constructor(
    private readonly tdb: TenantDb,
    private readonly realtime: RealtimeGateway,
    // forwardRef: settings ↔ columns ↔ fuel import each other, so at decoration
    // time this class reference can still be undefined (file load order) —
    // Nest then fails with "can't resolve dependencies … ?" at boot.
    @Inject(forwardRef(() => SettingsService))
    private readonly settings: SettingsService,
    @Inject(forwardRef(() => SalesService))
    private readonly sales: SalesService,
    private readonly shifts: ShiftsService,
    private readonly license: LicenseService,
    private readonly alerts: AlertsService,
    @Inject(forwardRef(() => FuelService))
    private readonly fuel: FuelService,
  ) {}

  /** Benzin ERP: the retail price (so'm/L, whole so'm) ONE nozzle sells at — its
   *  fuel type's price, or the Settings price for a nozzle with no fuel type
   *  (FuelService.priceForColumn). Never throws; 0 = not configured. */
  private async priceFor(columnId: string): Promise<number> {
    return Math.round(Number(await this.fuel.priceForColumn(columnId).catch(() => 0)) || 0);
  }

  private get repo() {
    return this.tdb.repoSync(FuelColumn);
  }

  /** Device-event journal repo (board-swap / counter-drop / tank-mismatch). */
  private get cdeRepo() {
    return this.tdb.repoSync(ColumnDeviceEvent);
  }

  /** Cloud deployment: pumps live on remote monoblock agents and this host has no
   *  local serial ports. True in multi-tenant mode (the central host never owns
   *  pumps). Single-DB on-prem runs the pumps on local serial ports. */
  private get cloudMode(): boolean {
    return this.tdb.multiTenant;
  }

  private reconnectTimer: NodeJS.Timeout | null = null;
  /** Set in beforeApplicationShutdown. Connection-status DB writes (connected
   *  true/false) are skipped while true: they fire OUTSIDE the per-column write
   *  queue (so the drain can't wait for them) and would race the pool teardown
   *  in the next shutdown phase. They're purely cosmetic — the reconnect sweep
   *  re-stamps `connected` correctly on the next boot. */
  private shuttingDown = false;

  async onModuleInit() {
    if (this.tdb.multiTenant) {
      // Multi-tenant: the central host owns no pumps, so only simulated (demo)
      // tenants have columns to open — their virtual pumps open immediately
      // and stay open.
      //
      // The first sweep is fire-and-forget so it does NOT delay app.listen():
      // blocking here lengthens the boot window (and a graceful reload's handoff).
      // The 10s interval below picks up anything the first pass missed.
      void this.sweepSimulatedTenants().catch(() => undefined);
      this.reconnectTimer = setInterval(() => {
        this.sweepSimulatedTenants().catch(() => undefined);
      }, 10_000);
      return;
    }
    await this.tdb.dataSource(); // ensure the default DS is open before the first sweep
    // Fire-and-forget so the serial sweep doesn't block the HTTP server from
    // listening; the 10s retry interval reopens anything not yet connected.
    void this.reconnectSweep().catch(() => undefined);
    // Retry columns that aren't open yet (port transiently busy on restart,
    // cable unplugged, pump powered off, …) so a failure isn't permanent.
    this.reconnectTimer = setInterval(() => this.reconnectSweep().catch(() => undefined), 10_000);
  }

  /** Graceful shutdown — runs in the `beforeApplicationShutdown` phase, which
   *  NestJS guarantees completes for ALL providers before any `onApplicationShutdown`
   *  fires. TenantConnectionService destroys the DB pools in that later phase, so
   *  by the time the pools close, every serial driver is stopped and every pending
   *  DB write below has drained. This is what prevents the deploy/restart race that
   *  surfaces as "Can't add new command when connection is in closed state": a late
   *  tick or Sbros sale-write hitting an already-destroyed pool. */
  async beforeApplicationShutdown() {
    // 0) Flag shutdown FIRST so the connection-status handlers below (which write
    //    outside the write queue) skip their DB writes — including the
    //    'disconnected' event that driver.close() emits in step 2.
    this.shuttingDown = true;
    // 1) Stop the reconnect sweep so no new driver (and no new write) is created.
    if (this.reconnectTimer) clearInterval(this.reconnectTimer);
    // 2) Close every driver — stops its poll timers, so no further ticks enqueue.
    for (const a of this.drivers.values()) await a.driver.close().catch(() => undefined);
    // 3) Drain all pending per-column write queues so in-flight updates finish
    //    against a still-open pool. Wait for the LATEST promise per key (the tail
    //    of each FIFO chain), which resolves only after every earlier write does.
    const pending = Array.from(this.writeQueues.values()).map((p) => p.catch(() => undefined));
    if (pending.length) {
      this.log.log(`draining ${pending.length} column write queue(s) before shutdown`);
      await Promise.all(pending);
    }
  }

  /** Single-DB: open any active column that isn't connected yet. Idempotent. */
  private async reconnectSweep() {
    const tenantDb = this.tdb.fallbackDb;
    const cols = await this.repo.find({ where: { active: true } });
    for (const c of cols) {
      if (this.drivers.has(this.dkey(c.id))) continue;
      // openColumn already logs the reason; a still-unavailable port just
      // retries on the next sweep.
      await this.openColumn(c, tenantDb).catch(() => undefined);
    }
  }

  /** Simulated (demo) tenants: open active columns regardless of any agent —
   *  each gets a virtual pump. One ALS scope per tenant DB. */
  private async sweepSimulatedTenants() {
    for (const tenantDb of this.simulatedDbs()) {
      await runWithTenant(tenantDb, async () => {
        await this.tdb.dataSource(); // ensure the tenant DS is open
        const repo = await this.tdb.repo(FuelColumn);
        const cols = await repo.find({ where: { active: true } });
        for (const c of cols) {
          if (this.drivers.has(this.dkey(c.id))) continue;
          await this.openColumn(c, tenantDb).catch(() => undefined);
        }
      }).catch(() => undefined);
    }
  }

  /** Open or re-open a column connection within tenant `tenantDb` (defaults to
   *  the acting request tenant — controller callers omit it). */
  async openColumn(column: FuelColumn, tenantDb: string = this.actingDb()) {
    const key = `${tenantDb}::${column.id}`;
    if (this.drivers.has(key)) return;
    if (!column.comPort) return; // unassigned ("tanlanmagan") column — nothing to open
    // Simulated (demo) tenant: drive a virtual pump — no serial port.
    const simulated = this.isSimulatedDb(tenantDb);
    // Cloud mode (multi-tenant): the backend host has no pumps, so never try a
    // local port there. Simulated tenants are exempt: their virtual pump opens
    // with no port at all.
    if (!simulated && this.cloudMode) return;
    // A row with no pump protocol has no driver in this build (pump-driver.factory.ts):
    // its port is left alone — the bookkeeping of a rejected port, once per column.
    if (!simulated && column.protocol !== 'dart') {
      if (!this.failedColumns.has(`${key} no protocol`)) {
        this.failedColumns.add(`${key} no protocol`);
        await this.repo.update({ id: column.id }, { connected: false }).catch(() => undefined);
        this.log.warn(`column ${column.number} (${column.comPort}) not connected: no pump protocol set — only Wayne DART is supported`);
      }
      return;
    }
    // NB: a process restart does NOT arm pendingReconcile (only a mid-run
    // disconnect/lost does). Deliberate: the Sbros-time check anchors on the
    // LAST SALE's 902, so any fuel dispensed across a restart is recovered at
    // the next fill's Sbros — inserted as a 'lost' row right BEFORE that sale,
    // keeping the Sales 902 column strictly sequential (lost(C−L) → sale(C)).
    // Shift close (applyShiftReconcile) is the second net for the same window.
    // Resolve the actual device node to open. On Linux a USB↔COM adapter can
    // re-enumerate (/dev/ttyACM0 → ttyACM1) after a replug/power blip, leaving
    // the stored path dangling; auto-detect the live one so we reconnect without
    // a manual edit/restart. Simulated columns keep their stored synthetic port.
    // A DART row keeps its configured port too: the port is shared by all the
    // dispenser's nozzles, so "the one free adapter" auto-detect cannot apply.
    const path =
      simulated || column.protocol === 'dart' ? column.comPort : await this.resolveComPort(column, tenantDb);
    if (!path) return;
    // A local column is driven by the adapter its `protocol` names (Wayne DART);
    // simulated columns get an in-memory virtual pump that implements
    // IPumpDriver directly.
    const driver = await createPumpDriver({
      columnId: column.id,
      comPort: path,
      baudRate: column.baudRate,
      address: column.deviceAddress,
      columnNumber: column.number,
      protocol: column.protocol ?? null,
      terminalFill: column.terminalFill !== false,
      // DART: each LT-B Pro gun is its own pump address with a single nozzle (1);
      // `nozzleNumber` on the row is the dispenser's own label, not a wire value.
      nozzle: 1,
      simulated: simulated
        ? {
            // Seed the 902 from the stored baseline so it stays monotonic across
            // restarts (a reset to 0 would trip the board-swap anti-tamper).
            initialLifetimeL:
              column.lastLifetimeCounterL != null
                ? Number(column.lastLifetimeCounterL)
                : column.lastLifetimeSeen != null
                  ? Number(column.lastLifetimeSeen)
                  : 0,
            litersPerSecond: this.simFillLps,
          }
        : undefined,
    }).catch(async (err: any) => {
      // The factory rejected the port (absent, busy, unknown device, no HELLO): the
      // column is not connected — same bookkeeping as an open() failure below,
      // logged once per column so the 10 s sweep doesn't spam the log.
      await this.repo.update({ id: column.id }, { connected: false }).catch(() => undefined);
      if (!this.failedColumns.has(key)) {
        this.failedColumns.add(key);
        this.log.warn(`column ${column.number} (${path}) not connected: ${err.message}`);
      }
      throw err;
    });

    driver.on('connected', (info) =>
      runWithTenant(tenantDb, async () => {
        if (this.shuttingDown) return;
        await this.repo.update({ id: column.id }, { connected: true, lastSeenAt: new Date() });
        this.realtime.emitColumn(column.id, 'connected', info);
      }),
    );
    driver.on('disconnected', () =>
      runWithTenant(tenantDb, async () => {
        // close() emits this during shutdown — skip the DB write (it bypasses the
        // write queue and would race the pool teardown). Cosmetic only; reboot
        // re-stamps connected via the reconnect sweep.
        if (this.shuttingDown) return;
        // Outage → arm an auto wire-gap reconcile for the next clean idle.
        this.pendingReconcile.set(key, this.pendingReconcile.get(key) ?? new Date());
        this.shiftCounters.delete(key);
        await this.repo.update({ id: column.id }, { connected: false });
        this.realtime.emitColumn(column.id, 'disconnected', {});
      }),
    );
    // Unexpected port death (USB unplug / adapter reset). Drop the driver and
    // re-open after a short delay to let the OS finish re-enumerating.
    driver.on('lost', (lostInfo) =>
      runWithTenant(tenantDb, async () => {
        if (this.shuttingDown) return; // app going down — don't write or reschedule
        if (this.drivers.get(key)?.driver !== driver) return; // already replaced
        // Outage → arm an auto wire-gap reconcile for the next clean idle (the
        // flag is keyed by dkey, so it survives the driver being replaced below).
        this.pendingReconcile.set(key, this.pendingReconcile.get(key) ?? new Date());
        this.shiftCounters.delete(key);
        this.drivers.delete(key);
        await this.repo.update({ id: column.id }, { connected: false }).catch(() => undefined);
        this.realtime.emitColumn(column.id, 'disconnected', {});
        if (lostInfo?.expected) this.log.log(`column ${column.number} (${path}) restarting for a firmware update — will reconnect`);
        else this.log.warn(`column ${column.number} (${path}) lost — will retry`);
        // Re-read the row before reopening: an auto-detected port was persisted
        // only to the DB (this `column` object still carries the configured one —
        // bench 2026-09-24: the retry went to the vacated COM12), and the column
        // may have been deactivated/deleted meanwhile (closeColumn had no driver
        // to close during this window, so only this check keeps it closed).
        setTimeout(
          () =>
            runWithTenant(tenantDb, async () => {
              const fresh = await this.repo.findOne({ where: { id: column.id, active: true } });
              if (fresh) await this.openColumn(fresh, tenantDb);
            }).catch(() => undefined),
          3000,
        );
      }),
    );
    // The dongle dropped our session on host silence (the backend stood still ≥ 3 s) and the driver
    // ATTACHed again on the open port (≈ 0.1 s) instead of the close → 3 s → re-open above. The dongle's
    // actor restarted with the session (ADR-0001: ATTACH = a fresh actor), so this column is in the state
    // the old path left it in after its re-open — recreate exactly that state here, without the port
    // churn: arm the 902 reconcile for the next clean idle, forget the pult's 901, drop the staged order
    // (the dongle does not know it any more — a fill still flowing is a pult fill to it and books as
    // today), re-seed the prices. Sales booking is untouched; a completion already in flight keeps its
    // own staging snapshot (fillSeq-gated tail). The dongle's EVT CONNECTED after the ATTACH drives the
    // `connected` handler above (DB flag + the dashboard's /columns refetch), as on any open.
    driver.on('reattached', ({ reason }) =>
      runWithTenant(tenantDb, async () => {
        if (this.shuttingDown) return;
        const a = this.drivers.get(key);
        if (!a || a.driver !== driver) return; // replaced meanwhile
        this.pendingReconcile.set(key, this.pendingReconcile.get(key) ?? new Date());
        this.shiftCounters.delete(key);
        a.fillSeq = (a.fillSeq ?? 0) + 1;
        a.shiftId = null;
        a.operatorId = null;
        a.operatorName = null;
        a.clientId = null;
        a.vehiclePlate = null;
        a.payments = null;
        a.paymentMethod = null;
        a.pricePerLiter = 0;
        a.litersTarget = null;
        a.fullFill = false;
        const seedPrice = await this.priceFor(column.id);
        if (seedPrice > 0) {
          driver.seedPricePerLiter(seedPrice);
          driver.setLedgerPricePerLiter(seedPrice);
        }
        this.log.warn(`column ${column.number} (${path}): session re-attached on the open port (${reason}) — staged order dropped, 902 reconcile armed`);
      }),
    );
    // An ERP order (armed dose / 0 L fill) was wiped EXTERNALLY (keypad Sbros)
    // with nothing dispensed — no `completed` will ever follow, so without this
    // the staged order outlives the dose as a ghost "Buyurtma" badge (bench
    // 2026-07-19: 5 L order, valve never opened, pult Sbros → badge stuck).
    // Only the two DISPLAY fields are voided — sale metadata (shift/operator/
    // payments) is untouched, no sale is being written. Synchronous memory
    // write, so no tenant context/write queue needed. Guarded on the driver
    // really being empty so a stale event can't wipe a NEWER order staged a
    // beat earlier (same race class the completed handler seq-gates).
    driver.on('orderVoid', () => {
      const a = this.drivers.get(key);
      if (!a || a.driver !== driver) return;
      const d = driver as any;
      if (d.doseArmed || d.hasFillOnTablo || d.liveState === 'filling') return;
      if (a.litersTarget != null || a.fullFill) {
        a.litersTarget = null;
        a.fullFill = false;
        this.log.log(`column ${column.number}: staged order voided (cleared externally at 0 L)`);
      }
    });
    // Protocol v1.3 (capability OPERATOR_DOSE): the dose the operator set on the pult
    // keypad / the TRK, or the dose of a fill that is not ours (null = it is gone).
    // Display only: the dashboard card shows it next to the live litres; it is never an
    // order and never touches a sale. A device without the capability never emits
    // this, so nothing changes for it.
    driver.on('operatorDose', ({ dose }) =>
      runWithTenant(tenantDb, async () => {
        if (this.shuttingDown) return;
        this.realtime.emitColumn(column.id, 'operator-dose', { dose });
      }),
    );
    driver.on('needsOrder', ({ on }) =>
      runWithTenant(tenantDb, async () => {
        if (this.shuttingDown) return;
        this.realtime.emitColumn(column.id, 'needs-order', { on });
      }),
    );
    driver.on('displayCleared', () =>
      runWithTenant(tenantDb, async () => {
        if (!this.shuttingDown) this.setLastFill(column.id, null);
      }),
    );
    driver.on('tick', (t) =>
      runWithTenant(tenantDb, async () => {
        if (t.state === 'filling') this.setLastFill(column.id, null); // the next customer
        // Always notify clients first (lossless realtime). Stamp doseArmed (a 0 L
        // armed-but-unflowed dose — a driver getter, not a TrkTick field) onto the
        // payload so the dashboard card / fill modal flip to "Doza bor"/Resume the
        // instant the pump goes idle with a live dose. Without this it rode only the
        // slow /columns refetch, so the card showed "Bo'sh"/Start for up to 60 s.
        this.realtime.emitColumn(column.id, 'tick', { ...t, doseArmed: !!(driver as any).doseArmed });

        // Alert the dashboard if THIS pump's own price has drifted from the
        // settings price (idle = the pump reports its authoritative per-liter).
        // Detached + throttled so it never blocks or spams the tick stream.
        if (t.state === 'idle') void this.checkPriceMismatch(column, driver, key);

        // Skip stale "filling" ticks that arrive after the driver already stopped.
        // Without this guard a slow tick write can clobber the idle state written
        // by stop()/completed and leave the row stuck on "filling".
        const driverState = (driver as any).state;
        if (t.state === 'filling' && driverState !== 'filling') return;

        await this.runWrite(column.id, () =>
          this.repo.update(
            { id: column.id },
            // liveLiters/liveAmount/status are an ephemeral fast-read mirror that
            // ticks every second during a fill. Pin `version` to itself so TypeORM
            // skips its automatic +1 bump (UpdateQueryBuilder only auto-increments
            // the @VersionColumn when it isn't already in the SET) — otherwise the
            // optimistic-lock version climbs +1/sec for no real edit.
            { liveLiters: t.liters, liveAmount: t.amount, status: t.state, lastSeenAt: new Date(), version: () => '`version`' },
          ),
        );

        // Auto-reconcile after a reconnect: on the FIRST clean idle (code 05, no
        // fill on the tablo) following an outage, recover fuel dispensed while the
        // ERP was offline — without waiting for the next Sbros or shift close.
        // 902 is only reliable at clean idle, so we gate on liters===0. The flag
        // is cleared BEFORE firing so it runs exactly once per outage. Fired
        // detached (not awaited) so it never blocks the tick write queue.
        if (t.state === 'idle' && Number(t.liters) === 0 && this.pendingReconcile.has(key)) {
          const lostAt = this.pendingReconcile.get(key);
          this.pendingReconcile.delete(key);
          void runWithFillial(column.fillialId ?? null, false, async () => {
            try {
              const r = await this.reconcileWireGap(column.id, { reason: 'lost', lostAt });
              if (r.outcome === 'recovered') {
                this.realtime.emitColumn(column.id, 'lost', {
                  columnId: column.id,
                  columnNumber: column.number,
                  liters: r.gap,
                  saleId: r.saleId,
                });
                this.log.log(`column ${column.number}: auto-reconcile on reconnect recovered +${r.gap} L`);
              }
            } catch (e: any) {
              this.log.warn(`auto-reconcile on reconnect column ${column.number}: ${e.message}`);
            }
          });
        }
      }),
    );
    driver.on('completed', (c) => {
      // ── Synchronous prologue: runs INSIDE driver.emit('completed') ──
      // A Sbros-time reconcile runs below, so disarm the reconnect auto-
      // reconcile — it would otherwise double-read the counter for a gap this
      // handler already covers.
      this.pendingReconcile.delete(key);
      this.shiftCounters.delete(key); // v1.5: the pult's 901 grew by this fill — the Columns page shows «Ko'rish» again
      const active = this.drivers.get(key);
      const isPult = c.reason === 'pult_initiated';
      const hasLiters = Number(c.liters) > 0 || Number(c.amount) > 0;
      const byOperator = this.operatorSbros.has(key);

      // SYNCHRONOUS staging snapshot — taken before any await (and before this
      // handler queues behind a previous completion, see `prev` below), i.e.
      // still inside driver.emit('completed'), which itself runs inside the
      // sbros()/poll that finalised THIS fill. A concurrent startFilling()
      // overwrites active.* strictly AFTER this point (it is awaiting that
      // same sbros()), so the snapshot always carries the metadata of the
      // fill that actually completed — and `fillSeq` marks which staging
      // generation it was, so the tail cleanup below never wipes a NEWER
      // order's staging (RC-A: the silent-skip / 30 L incident race).
      const staged = active
        ? {
            fillSeq: active.fillSeq ?? 0,
            shiftId: active.shiftId,
            operatorId: active.operatorId,
            operatorName: active.operatorName,
            clientId: active.clientId ?? null,
            vehiclePlate: active.vehiclePlate ?? null,
            paymentMethod: active.paymentMethod,
            payments: active.payments ?? null,
            pricePerLiter: active.pricePerLiter,
            // Non-null when this completion was triggered by a «Saqlash va Sbros»
            // that carried the operator's payment/client/plate/split — the only
            // attribution a PULT-initiated fill can legitimately be given.
            sbrosPatch: active.sbrosPatch ?? null,
            autoSbrosMinutes: active.autoSbrosMinutes ?? null,
          }
        : null;
      const stagingCurrent = () => !!active && !!staged && (active.fillSeq ?? 0) === staged.fillSeq;

      // Void the staged ORDER (dashboard "Buyurtma" badge) FIRST — the
      // counter reads below can throw on a serial hiccup and skip the tail
      // cleanup, after which the stale staging resurfaces on the card via
      // the 60s /columns refetch (reported: badge stuck after a PULT-side
      // Sbros). These two fields are display-only — the sale record below
      // never reads them; the rest of active.* (shift/operator/client/
      // payments) MUST survive until the sale is written. Seq-gated: if a
      // newer order is already staged, its badge must survive this handler.
      if (active && stagingCurrent()) {
        active.litersTarget = null;
        active.fullFill = false;
      }

      // Handler EXECUTION queues on the per-column completion FIFO (`await
      // prev` below) — see completionChain: the second of two back-to-back
      // completions must observe the first one's inserted sale when it reads
      // the 902 anchor, or the duplicate-completion guard degrades to a race.
      const prev = this.completionChain.get(key) ?? Promise.resolve();
      const done = runWithTenant(tenantDb, () =>
        // Pult/lost sales are recorded HERE in a driver event (no HTTP request),
        // so set the branch context to THIS COLUMN's fillial — otherwise the
        // FillialSubscriber + getCurrentOpenShift() fall back to the terminal
        // default branch and the sale lands on the wrong fillial/shift.
        runWithFillial(column.fillialId ?? null, false, async () => {
          await prev; // FIFO barrier — previous completion fully persisted

          // For ERP-initiated fills the shift/operator/client metadata is the
          // staging snapshot above. For pult-initiated fills there is no
          // staging — pull the open shift on the fly and attribute the sale to
          // the on-duty operator (who opened the shift), with payment method 'card'.
          const shift = isPult ? await this.shifts.getCurrentOpenShift().catch(() => null) : null;
          // The tender of a fill nobody chose one for (Settings).
          const defaultTender = await this.defaultTender();
          let shiftId = isPult ? (shift?.id ?? null) : (staged?.shiftId ?? null);

          // An ERP-commanded fill with real litres but NO staged shift can only
          // mean the staging was lost (ERP restart mid-fill, or a regression of
          // the RC-A race). The old behaviour skipped the sale in total silence —
          // NEVER again: attribute it to the current open shift like a pult fill
          // (payment left null for the operator/admin to classify) and log at
          // error level, which reaches Telegram via the edge error relay.
          let fallbackShift: { id: string; operatorId?: string | null; operatorName?: string | null } | null = null;
          if (!isPult && hasLiters && !shiftId) {
            fallbackShift = await this.shifts.getCurrentOpenShift().catch(() => null);
            shiftId = fallbackShift?.id ?? null;
            this.log.error(
              `column ${column.number}: ERP fill completed with NO staged shift (${c.liters} L / ${c.amount} so'm) — ` +
                (fallbackShift
                  ? `staging lost; sale attributed to open shift (operator ${fallbackShift.operatorName ?? '—'}), payment unset`
                  : `staging lost AND no open shift — sale NOT recorded here; wire-gap reconcile must recover the litres`),
            );
          }

          // Read the pult 902 (lifetime) here — `completed` fires at Sbros, so the
          // pump is at clean idle (code 05). It's the post-fill total stamped on
          // this sale row AND the anchor for the lost-reconcile below. Read it
          // THROUGH the trust filter (multi-sample + plausibility): a firmware
          // wrong-slot garbage read comes back null instead of a phantom 800 000 L.
          // On null we skip the lost reconcile AND leave the baseline / sale 902
          // untouched (see the null-guards below), so one bad read can never
          // poison this column's future reconciles or its Sales-table counter.
          const current902 = await this.readTrustedCounter(column.id, driver);

          // Anti-tamper: every clean-idle 902 read is checked for a board-swap drop.
          await this.checkDeviceIntegrity(column.id, column.number, current902);

          // ── Lost (reconcile) FIRST, then the transaction ──
          // At this Sbros the wire counter advanced from the baseline B by (C − B).
          // The fill we're about to record is `c.liters`; any remainder is fuel
          // dispensed with no matching ERP sale (pult / while ERP was away) → recover
          // it as a 'lost' sale. It's stamped with the PRE-fill 902 (C − fillLiters)
          // and inserted BEFORE the transaction, so the Sales 902 column reads in
          // order: …, lost(C−L), transaction(C).
          // Set true below when the lifetime meter did NOT advance past the last
          // recorded sale — a duplicate 'completed' for a fill already booked.
          let duplicateCompletion = false;
          if (current902 != null) {
            const fillL = Number(c.liters) || 0;
            // Anchor the gap on the LAST recorded sale's 902 (self-healing, no
            // timestamp-boundary double-subtraction). null → first-ever fill,
            // nothing to reconcile (baseline is stamped after the transaction).
            const ag = await this.anchoredGap(column.id, current902, fillL);
            if (ag != null) {
              // Duplicate-completion guard (defense in depth for the 1.0.30
              // double-emit incident): the lifetime meter sits EXACTLY at the last
              // recorded position (anchor + litres of sales inserted after that
              // row), yet we're about to book fillL > 0. A pump cannot dispense
              // fuel without advancing 902, so this is the same fill completing
              // twice — a second 'completed' from ANY source, not just the
              // sbros/poll race. Suppress the transaction insert below. Exact-zero
              // match ONLY (Math.abs): a BACKWARD reading (board swap / stale
              // lower read — readTrustedCounter deliberately lets stable lower
              // values through) must NOT suppress a real sale; it falls through to
              // the pre-fix behaviour (book + NEGATIVE-gap warn), which can
              // over-book but never silently loses money. recordedAfter covers a
              // preceding sale whose own 902 read failed (NULL on the row) — its
              // litres still advance the meter past the older anchor.
              // The driver's sbrosInProgress guard is the PRIMARY fix; this is the
              // last line that keeps a double-emit from ever double-billing.
              if (
                fillL > ColumnsBusService.GAP_EPSILON_L &&
                Math.abs(current902 - (ag.anchor + ag.recordedAfter)) <=
                  ColumnsBusService.GAP_EPSILON_L
              ) {
                duplicateCompletion = true;
              }
              // Tripwire: a meaningfully negative gap means the anchor math
              // disagrees with the wire counter (recorded litres exceed the
              // counter advance) — that was the silent symptom of the same-second
              // window bug. Never skip it silently again.
              if (!duplicateCompletion && ag.gap < -ColumnsBusService.GAP_EPSILON_L) {
                this.log.warn(
                  `column ${column.number}: NEGATIVE wire gap ${ag.gap} L at Sbros ` +
                    `(anchor=${ag.anchor}, 902=${current902}, fill=${fillL}) — reconcile anchors need checking`,
                );
              }
              const before = +(current902 - fillL).toFixed(3); // 902 just before this fill
              const lostId = await this.recordLostSale(column.id, column.number, ag.gap, before).catch(() => null);
              if (lostId != null) {
                this.realtime.emitColumn(column.id, 'lost', {
                  columnId: column.id,
                  columnNumber: column.number,
                  liters: ag.gap,
                  saleId: lostId,
                });
              }
            }
          }

          if (duplicateCompletion && c.foundAtConnect) {
            // Figures the pump was still showing when the driver connected, and
            // the lifetime counter has not moved since the last sale: the fill
            // is already in the books. Every restart on a Real-Tech dispenser.
            this.log.log(
              `column ${column.number}: the pump still shows its last fill (${c.liters} L) and 902 ${current902} ` +
                `has not moved since the last sale — already booked, nothing inserted`,
            );
          } else if (duplicateCompletion) {
            // LOUD (reaches Telegram via the edge error relay) so a mis-fire is
            // never a silent lost sale — if this ever suppresses a real fill the
            // operator sees it and can re-book. Legit fills always advance 902.
            this.log.error(
              `column ${column.number}: DUPLICATE completion suppressed — 902 ${current902} did not advance ` +
                `past the last recorded sale (fill ${c.liters} L already booked) — no sale inserted`,
            );
          }
          // ── Who/how the sale is attributed ──────────────────────────────────
          // The operator's entry wins whenever it exists:
          //  - ERP-initiated fill → the staging snapshot (as before);
          //  - PULT-initiated fill finalised from the modal → the fields the
          //    «Saqlash va Sbros» request itself carried (`sbrosPatch`). Before
          //    this, such a fill was ALWAYS booked as a bare 'card' sale with no
          //    client/plate/split, silently dropping everything the operator had
          //    just picked (reported 2026-08-01).
          //  - PULT fill reset at the pump itself (no ERP save) → null, and the
          //    'card' on-site default below.
          //  - staging-lost fallback → nothing is known; payment stays NULL so the
          //    row can be classified later via updatePayment.
          //
          // The save's fields travel ONLY in `sbrosPatch` (sbros() no longer
          // writes them into the long-lived `a.*` staging — see there), so the
          // merge that used to happen implicitly through `a.*` is explicit here:
          // an ABSENT key keeps what startFilling staged, an explicit null clears
          // it. Same visible behaviour for an ERP fill, but a save that never
          // reaches a completion now leaves nothing behind on the column.
          const save = fallbackShift ? null : (staged?.sbrosPatch ?? null);
          const attrib = fallbackShift
            ? null
            : isPult
              ? save
                ? {
                    clientId: save.clientId ?? null,
                    vehiclePlate: save.vehiclePlate ?? null,
                    paymentMethod: save.paymentMethod ?? defaultTender,
                    payments: save.payments ?? null,
                  }
                : null
              : {
                  clientId: save && save.clientId !== undefined ? save.clientId : (staged?.clientId ?? null),
                  vehiclePlate:
                    save && save.vehiclePlate !== undefined ? save.vehiclePlate : (staged?.vehiclePlate ?? null),
                  paymentMethod: save?.paymentMethod ?? staged?.paymentMethod ?? defaultTender,
                  payments: save && save.payments !== undefined ? save.payments : (staged?.payments ?? null),
                };

          const meaningful = hasLiters && !!shiftId && !duplicateCompletion;
          let saleId: string | number | null = null;
          if (meaningful) {
            try {
              // Price resolution:
              //  - ERP-initiated ('pos'): the per-liter LOCKED at startFilling
              //    (active.pricePerLiter) — immune to a settings change while the
              //    fill sits on the tablo.
              //  - Pult-initiated ('trk'): ALWAYS the CURRENT settings price.
              //    active.pricePerLiter is per-ERP-fill staging; it used to leak
              //    into pult fills (it was never reset after completion), so a
              //    pult fill after a price change was recorded at the OLD price
              //    (the 6800-vs-7000 incident). The pump's firmware price is
              //    display-only — the ledger prices from settings.
              let ppl: number;
              if (isPult || fallbackShift) {
                // Pult fill OR a staging-lost fallback (its staged price was
                // already cleared): ALWAYS the current settings price.
                ppl = await this.priceFor(column.id);
                // Settings unreadable/unset — the last staged price beats 0.
                if (ppl <= 0) ppl = staged?.pricePerLiter ?? 0;
              } else {
                ppl = staged?.pricePerLiter ?? 0;
              }
              const sale = await this.sales.recordCompletedFill({
                columnId: column.id,
                columnNumber: column.number,
                shiftId,
                // Pult fill / staging-lost fallback → the current shift's operator.
                operatorId: isPult
                  ? (shift?.operatorId ?? null)
                  : fallbackShift
                    ? (fallbackShift.operatorId ?? null)
                    : (staged?.operatorId ?? null),
                operatorName: isPult
                  ? (shift?.operatorName ?? null)
                  : fallbackShift
                    ? (fallbackShift.operatorName ?? null)
                    : (staged?.operatorName ?? null),
                clientId: attrib?.clientId ?? null,
                vehiclePlate: attrib?.vehiclePlate ?? null,
                // No operator attribution (pult fill reset at the pump) → 'card',
                // the on-site default, so the Sales row isn't "—". A staging-lost
                // fallback records NULL: nobody knows the tender — the row stays
                // editable (updatePayment) for later classification.
                paymentMethod: attrib ? attrib.paymentMethod : fallbackShift ? null : defaultTender,
                // Split breakdown. Allowed WITH or without a client: a split is
                // between real tenders, so a corporate fill paid by split is settled
                // at the pump (recorded 'paid', not debt). Re-anchored to the ACTUAL
                // amount in recordCompletedFill — which matters for a pult fill,
                // whose total is only known once it is on the tablo.
                payments: attrib?.payments ?? null,
                liters: c.liters,
                // Derive the amount from the LOCKED per-liter (ppl) so the row is
                // always internally consistent (amount === amountFor(liters, pricePerLiter))
                // even if the settings price changed while the fill sat on the
                // tablo. Trusting the driver's live `c.amount` could persist a
                // value priced at the NEW rate against the OLD pricePerLiter.
                amount: amountFor(Number(c.liters), ppl),
                pricePerLiter: ppl,
                // Map the driver's mechanical outcome to the DB's source-of-command
                // taxonomy: 'pult_initiated' → 'trk' (column did it), anything else
                // (target / manual_stop / error) → 'pos' (ERP modal drove it).
                reason: isPult ? 'trk' : 'pos',
                // 902 (lifetime) after this fill — shown in the Sales table.
                // NULL when the read was refused (keypad Pusk right after Sbros):
                // it stays NULL — only measured values are stored; the Sales list
                // derives a figure at read time from the neighbours (sales/sales902.ts).
                lifetimeCounterL: current902,
              });
              saleId = (sale as any)?.id ?? null;
              // Full per-sale trace line — makes every fill (pos/trk) followable
              // in the daily-rotated 90-day combined log WITHOUT opening the DB:
              // column, source, volume, money, operator, tender, 902, sale id.
              // Pairs with the driver's SBROS line + the 'lost' recovery line.
              this.log.log(
                `column ${column.number}: SALE ${(sale as any).reason} ${(sale as any).liters} L / ` +
                  `${(sale as any).amount} so'm / op=${(sale as any).operatorName ?? '—'} / ` +
                  `pay=${(sale as any).paymentMethod ?? '—'}` +
                  `${(sale as any).clientName ? ` / client=${(sale as any).clientName}` : ''}` +
                  `${(sale as any).vehiclePlate ? ` / plate=${(sale as any).vehiclePlate}` : ''}` +
                  ` / 902=${current902 ?? '—'} / id=${saleId}`,
              );
              // Incident guard: a pult fill that physically ran at a different
              // firmware price than the ledger price must be LOUD — error level
              // reaches Telegram via the edge error relay, and the dashboard
              // shows the standing mismatch popup. (The pump charged the tablo
              // at ITS price; the sale row is priced from settings — the cash
              // drawer and the ledger disagree until the price is re-pushed.)
              if (isPult) {
                const pumpP = Math.round(Number((driver as any).pumpPrice));
                if (pumpP > 0 && ppl > 0 && pumpP !== ppl) {
                  this.log.error(
                    `column ${column.number}: pult sale recorded at settings price ${ppl}, ` +
                      `but pump firmware holds ${pumpP} — re-push the price (settings price card)`,
                  );
                  this.realtime.emitColumn(column.id, 'price-mismatch', {
                    columnNumber: column.number,
                    pumpPrice: pumpP,
                    settingsPrice: ppl,
                  });
                }
              }
            } catch (e: any) {
              this.log.error(`Failed to persist sale: ${e.message}`);
            }
          }

          // Advance the 902 baseline to the post-fill lifetime so the NEXT Sbros
          // measures its gap from here (after both the lost + the transaction above).
          if (current902 != null) {
            await this.stamp902(column.id, current902);
          }

          // Set the row to idle but KEEP the live liters/amount — the pump retains
          // the last fill on its tablo until Sbros, and continuous polling mirrors
          // it. Zeroing happens on Sbros. We use the per-column write queue so this
          // lands AFTER any in-flight tick writes.
          await this.runWrite(column.id, () =>
            this.repo.update({ id: column.id }, { status: 'idle', lastSeenAt: new Date() }),
          );

          // Enrich the completion payload with the per-fill metadata so clients
          // can render a meaningful toast / summary without an extra round-trip.
          this.realtime.emitColumn(column.id, 'completed', {
            ...c,
            columnNumber: column.number,
            saleId,
            // Mirror what was actually booked above (attrib), not the raw staging —
            // otherwise a pult fill's toast shows a previous fill's leftovers.
            clientId: attrib?.clientId ?? null,
            vehiclePlate: attrib?.vehiclePlate ?? null,
            paymentMethod: attrib?.paymentMethod ?? (isPult ? defaultTender : null),
            operatorName: staged?.operatorName ?? null,
            // Non-null when the station saved this fill by itself (auto-Sbros).
            autoSbrosMinutes: staged?.autoSbrosMinutes ?? null,
          });

          // Nobody pressed Sbros: the pump is already reset for the next customer, so
          // the card keeps what this one took. Not over an order staged meanwhile.
          if (hasLiters && !byOperator && stagingCurrent() && (driver as any).state !== 'filling') {
            this.setLastFill(column.id, { liters: Number(c.liters), amount: Number(c.amount), at: new Date().toISOString() });
          }

          // Clear per-fill metadata — but ONLY if it still belongs to THIS
          // fill's staging generation. A concurrent startFilling() may already
          // have staged the NEXT order while this handler was awaiting the
          // counter reads; wiping it here was the RC-A race that silently
          // skipped the new fill's sale. Keep the driver entry either way.
          if (active && stagingCurrent()) {
            active.shiftId = null;
            active.operatorId = null;
            active.operatorName = null;
            active.clientId = null;
            active.vehiclePlate = null;
            active.payments = null;
            active.litersTarget = null;
            active.fullFill = false;
            // Defense in depth for the stale-price leak: the staged per-liter is
            // valid ONLY for the fill it was staged for (startFilling re-stages
            // every ERP fill; pult fills price from settings above).
            active.pricePerLiter = 0;
            // Same for the tender: it used to survive the fill it belonged to, so
            // getActiveFill() reported the PREVIOUS fill's method — which the modal
            // seeds. Harmless while pult sales ignored it; now that they honour the
            // operator's choice, a stale seed would book a tender nobody picked.
            // null: the modal then shows the station's default tender.
            active.paymentMethod = null;
          }
        }),
      );
      // Advance the FIFO tail (swallow rejections so one failed handler can't
      // wedge every later completion on this column).
      this.completionChain.set(key, done.catch(() => undefined));
      this.trackCompletion(key, done);
      return done;
    });

    this.drivers.set(key, {
      tenantDb,
      columnId: column.id,
      columnNumber: column.number,
      driver,
      shiftId: null,
      operatorId: null,
      operatorName: null,
      // null = nobody staged a tender. Every ERP fill overwrites it in startFilling(),
      // and completion resets it — so what getActiveFill() reports (→ the modal's
      // seed) is never a leftover.
      paymentMethod: null,
      pricePerLiter: 0,
      fillSeq: 0,
    });
    try {
      await driver.open();
      // Persist an auto-detected node so the UI + next boot reflect reality.
      if (path.toUpperCase() !== column.comPort.toUpperCase()) {
        await this.repo.update({ id: column.id }, { comPort: path }).catch(() => undefined);
        this.log.log(`column ${column.number}: comPort updated ${column.comPort} → ${path} (auto-detected)`);
      }
      // Seed the per-liter for the live total (we send price raw, so the
      // settings value equals the pump's field). Idle (code 05) polls refine it.
      // The ledger price additionally anchors pult-fill live totals to settings
      // (kept fresh on every price save via setPriceAll/setLedgerPriceAll).
      const seedPrice = await this.priceFor(column.id);
      if (seedPrice > 0) {
        driver.seedPricePerLiter(seedPrice);
        driver.setLedgerPricePerLiter(seedPrice);
      }
      // Recovered (or first connect) — log once.
      if (this.failedColumns.delete(key)) {
        this.log.log(`column ${column.number} (${path}) connected`);
      }
      void runWithTenant(tenantDb, () =>
        runWithFillial(column.fillialId ?? null, false, () => this.adoptCounter(column.id)),
      ).catch((e) => this.log.warn(`adoptCounter column ${column.number}: ${(e as Error).message}`));
      // NB: wire-gap reconciliation is NOT run inline here on connect — on
      // UZSG-1 firmware the whole-litre lifetime register can return wrong-slot values
      // during/after Pusk (phantom 250-300 L "gaps"). Instead `pendingReconcile`
      // (armed on mid-run disconnect/lost) defers it to the FIRST CLEAN IDLE
      // tick, where readTrustedCounter's stability+plausibility filter guards
      // the read — see the tick handler. A process RESTART relies on the
      // Sbros-time check instead (anchor = last sale's 902 spans the restart).
      // POST /columns/reconcile-counters remains as a manual sweep.
    } catch (err: any) {
      // Real-only: a column whose port can't open is not connected. Drop it so
      // it isn't treated as an open driver (e.g. by setPriceAll). Log once per
      // column so the 10s reconnect sweep doesn't spam the error log.
      // Unless the row was edited meanwhile: the entry is then the NEW driver, alive.
      if (this.drivers.get(key)?.driver !== driver) throw err;
      this.drivers.delete(key);
      await this.repo.update({ id: column.id }, { connected: false }).catch(() => undefined);
      if (!this.failedColumns.has(key)) {
        this.failedColumns.add(key);
        this.log.warn(`column ${column.number} (${path}) not connected: ${err.message}`);
      }
      throw err;
    }
  }

  async closeColumn(columnId: string) {
    const key = this.dkey(columnId);
    const a = this.drivers.get(key);
    if (!a) return;
    await a.driver.close();
    this.drivers.delete(key);
  }

  /** Settings → «Standart to'lov turi»; unreadable settings must not hold up a sale. */
  private async defaultTender(): Promise<DefaultPaymentMethod> {
    const m = (await this.settings.get().catch(() => null))?.defaultPaymentMethod;
    return m && DEFAULT_PAYMENT_METHODS.includes(m) ? m : 'card';
  }

  /** Something on this column is not saved yet: a running fill, one standing on the
   *  tablo, a released order. Its driver must not be replaced now. */
  hasUnfinishedFill(columnId: string): boolean {
    const d = this.drivers.get(this.dkey(columnId))?.driver;
    return !!d && (d.state === 'filling' || d.hasFillOnTablo || d.doseArmed);
  }

  isFilling(columnId: string): boolean {
    const a = this.drivers.get(this.dkey(columnId));
    return !!a && (a.driver as any).state === 'filling';
  }

  async startFilling(opts: {
    columnId: string;
    operatorId: string;
    operatorName: string;
    amount?: number;
    liters?: number;
    clientId?: string | null;
    vehiclePlate?: string | null;
    paymentMethod: 'cash' | 'card' | 'click' | 'payme' | 'oson' | 'humo' | 'transfer' | 'debt';
    /** Optional split-payment breakdown staged at start (non-corporate). Usually
     *  chosen later at Sbros when the final total is known; null clears it. */
    payments?: PaymentLine[] | null;
    shiftId?: string | null;
    /** Protocol v1.3: the operator ordered BY SUM and the station wants the pult /
     *  the TRK to show a sum dose. Honoured only under the conditions listed where
     *  the driver is called; otherwise the order is the litres target, as always. */
    sumDose?: boolean;
  }) {
    const col = await this.repo.findOne({ where: { id: opts.columnId } });
    if (!col || !col.active) throw new BadRequestException('Kolonka faol emas');
    // Faza C: license gate — block STARTING a fill without a valid lease. No-op
    // when LICENSE_ENFORCE is off. Deliberately NOT gating sbros/stop, so a fill
    // already in progress can still be finalized/recorded if the lease lapses
    // mid-fill (never strand dispensed fuel).
    await this.license.assertCanFill();
    // NB: a counter-drop / board-swap signal no longer BLOCKS fills — it's
    // recorded as a new column-history period + a 'warn' journal event, and
    // every sale is stamped with the active period (Sale.columnHistoryId) for
    // the audit trail instead.
    const settings = await this.settings.get();
    const ppl = await this.priceFor(opts.columnId);
    // No positive settings price → refuse EVERY ERP start (liters, amount and
    // full-fill alike). Without this a liters/full-fill order proceeds and the
    // sale books at 0 so'm (the amount-mode branch below was the only guarded
    // path) — silent free fuel on a commercial station. Pult (keypad) fills
    // can't be gated and keep their existing pump-price fallback.
    if (!(ppl > 0)) {
      throw new BadRequestException("Narx (1 L) sozlanmagan — Sozlamalar bo'limida narxni kiriting");
    }

    // Resolve the per-litre dose for the pump. If the operator targeted an
    // amount in so'm, divide by price-per-litre HERE (service-level) so:
    //   1) the math is visible in the API response and logs, not buried in the
    //      serial driver, and
    //   2) downstream code (driver, completion handler, sale write) always
    //      sees a normalised litres target regardless of input mode.
    // Rounded to 0.001 L = 1 ml, which is the resolution of the UZSG-1 wire
    // protocol's Volume field.
    let litersTarget: number | undefined =
      opts.liters !== undefined && opts.liters !== null ? Number(opts.liters) : undefined;
    if (litersTarget === undefined && opts.amount !== undefined && opts.amount !== null) {
      if (!(ppl > 0)) {
        throw new BadRequestException('Narx (1 L) sozlanmagan — summa litrga aylantirilmaydi');
      }
      // Whole millilitres, floored: never more than was paid for, and amountFor()
      // books such a fill at the sum itself. A pump that presets in 0.01 L floors on.
      litersTarget = litersForSum(Number(opts.amount), ppl);
      this.log.log(`startFill column №${col.number}: ${opts.amount} so'm ÷ ${ppl} so'm/L = ${litersTarget} L`);
    }
    // Safety floor: any computed dose under 0.05 L (=50 ml) is almost certainly
    // a parsing/locale bug on the client (e.g. "10.000" misread as 10 so'm at
    // 6000 so'm/L → 0.00167 L). A near-zero Doza loads no preset on the pump
    // and the column would dispense free-form until manual Stop — exactly the
    // overfill scenario reported by the operator. Reject loudly instead.
    if (litersTarget !== undefined && litersTarget < 0.05) {
      throw new BadRequestException(
        `Hisoblangan litr juda kichik: ${litersTarget} L. Summa to'g'ri kiritilganini tekshiring.`,
      );
    }

    // Enforce configured liter limits when the operator specified a target. The
    // "full fill" path (no amount/liters) bypasses the check — there's no
    // target to validate against. Limits are liters-only: amount-mode requests
    // have already been converted to `litersTarget` above, and the pump is
    // always driven by a litres dose.
    const minLiters = Number(settings.minFillLiters) || 0;
    const maxLiters = Number(settings.maxFillLiters) || 0;
    if (litersTarget !== undefined) {
      if (minLiters > 0 && litersTarget < minLiters) {
        throw new BadRequestException(`Minimal litr: ${minLiters}`);
      }
      if (maxLiters > 0 && litersTarget > maxLiters) {
        throw new BadRequestException(`Maksimal litr: ${maxLiters}`);
      }
    }

    const shift = opts.shiftId ?? (await this.shifts.getCurrentOpenShiftId());
    if (!shift) throw new BadRequestException("Ochiq smena yo'q — avval smenani oching");

    let active = this.drivers.get(this.dkey(col.id));
    if (!active) {
      await this.openColumn(col, this.actingDb()).catch(() => undefined);
      active = this.drivers.get(this.dkey(col.id));
    }
    // openColumn has several no-op exits (no COM device, unassigned port, cloud
    // mode with the agent offline, port not resolvable) that register NO driver.
    // Without this guard the old `!` assertion left `active` undefined and the
    // first `active.driver` access 500'd ("Cannot read properties of undefined
    // (reading 'driver')") — surface a clean, localized 400 instead.
    if (!active) {
      throw new BadRequestException('Kolonka ulanmagan — qurilma ulanishini tekshiring');
    }

    // Pre-fill price NOTICE (not a block): if the pump has REPORTED its firmware
    // price (code-05 idle poll or a confirmed setPrice — pumpPrice is 0 until
    // then) and it differs from settings, the fill still PROCEEDS. The sale is
    // always booked at the settings price, and the card is charged the ERP amount
    // (settings price), so the ledger stays internally consistent — the only
    // divergence is the tablo the customer momentarily sees. Blocking here was
    // asymmetric anyway: a pult-initiated fill can't be gated, so the block only
    // stranded POS fills without closing the gap. Instead we ALERT: emit the
    // standing-mismatch popup + warn (both prices) so the operator re-pushes the
    // price to the pump (settings price card → set-price), which also fixes the
    // tablo. (The 6800-vs-7000 incident is still surfaced — loudly — just not by
    // refusing to dispense.)
    {
      const pumpP = Math.round(Number((active.driver as any).pumpPrice));
      const settingsP = Math.round(ppl);
      if (pumpP > 0 && settingsP > 0 && pumpP !== settingsP) {
        this.realtime.emitColumn(col.id, 'price-mismatch', {
          columnNumber: col.number,
          pumpPrice: pumpP,
          settingsPrice: settingsP,
        });
        this.log.warn(
          `startFill column №${col.number}: pump price ${pumpP} != settings ${settingsP} — ` +
            `fill proceeds, sale books at settings ${settingsP}; re-push the price to the pump`,
        );
      }
    }

    // A previous fill may still be sitting on the tablo — stopped/paused but not
    // yet Sbros'd (e.g. a "to'liq quyish" the operator ended without pressing
    // Sbros). startFill()'s fresh-dose Sbros (and its local state reset) would
    // wipe it from both the pump and our counters, so that fill's sale would
    // NEVER be recorded. Finalise it FIRST, through the same Sbros path the
    // operator's button uses: sbros() snapshots the retained litres and emits
    // 'completed' → the handler inserts the sale + advances the 902 baseline.
    // We do this BEFORE overwriting active.* below, so the pending fill is
    // attributed to ITS operator/client/payment, not the new order's. Drain the
    // per-column write queue so the row settles before the new dose loads.
    if ((active.driver as any).hasFillOnTablo) {
      this.log.log(`startFill column №${col.number}: finalising pending tablo fill before new order`);
      const fin = await active.driver
        .sbros()
        .catch((e: any) => ({ ok: false as const, error: e?.message as string | undefined }));
      if (!fin.ok) {
        // Never arm a NEW dose on top of an unverified pump state — that is how
        // a stale dose ends up latched for the next keypad Pusk. The pending
        // fill stays on the tablo for the operator to settle first.
        throw new BadRequestException(
          `Tablodagi oldingi quyishni yakunlab bo'lmadi (${fin.error ?? 'Sbros tasdiqlanmadi'}) — avval uni saqlang`,
        );
      }
      await this.writeQueues.get(this.dkey(col.id))?.catch(() => undefined);
    }

    // New staging generation: a still-running completed-handler for the fill we
    // just finalised above compares its snapshotted seq against this and skips
    // its tail cleanup — so it can never wipe THIS order's staging (RC-A).
    this.setLastFill(opts.columnId, null);
    active.fillSeq = (active.fillSeq ?? 0) + 1;
    active.shiftId = shift;
    active.operatorId = opts.operatorId;
    active.operatorName = opts.operatorName;
    active.paymentMethod = opts.paymentMethod;
    active.payments = opts.payments ?? null;
    active.clientId = opts.clientId ?? null;
    active.vehiclePlate = opts.vehiclePlate ?? null;
    active.pricePerLiter = ppl;
    // Stage the order target for the dashboard card. No litresTarget → this is a
    // "To'liq quyish" (full-fill) order; the card shows that label instead.
    active.litersTarget = litersTarget ?? null;
    active.fullFill = litersTarget === undefined;

    // Protocol v1.3 — a SUM dose: the pult / the TRK show the ordered sum as the dose
    // and the column ends the fill at it. Used only when ALL of these hold; otherwise
    // the order goes out exactly as before, as the litres target computed above:
    //  - the station switched it on (Settings → sumDoseEnabled, default OFF);
    //  - the request asked for it and carries a whole-so'm amount the pump's field holds;
    //  - the device has the SUM_DOSE capability — the gate is the capability bit, never
    //    the product or the firmware number, so a device without it (a К ПК dongle
    //    today) keeps getting litres and starts getting sums the day it reports the bit;
    //  - the column's wire-confirmed price EQUALS the settings price: a sum dose lets the
    //    column's own price turn the sum into litres, so over a drifted price the customer
    //    would get litres the ERP did not sell (the device re-checks this itself).
    // Money is the same either way: the sale books litres × the settings price.
    const sumAmount = Math.round(Number(opts.amount));
    const wirePrice = Math.round(Number(active.driver.pumpPrice));
    const asSum =
      opts.sumDose === true &&
      settings.sumDoseEnabled === true &&
      litersTarget !== undefined &&
      (opts.liters === undefined || opts.liters === null) &&
      sumAmount === Number(opts.amount) &&
      sumAmount >= 1 &&
      sumAmount <= 999999 &&
      active.driver.sumDoseSupported &&
      wirePrice > 0 &&
      wirePrice === Math.round(ppl);
    if (opts.sumDose === true && !asSum) {
      this.log.log(
        `startFill column №${col.number}: sum dose not used (setting ${settings.sumDoseEnabled === true ? 'on' : 'off'}, ` +
          `device ${active.driver.sumDoseSupported ? 'can' : 'cannot'}, pump price ${wirePrice || 'unknown'}, ` +
          `settings ${Math.round(ppl)}) — litre dose ${litersTarget} L`,
      );
    }

    try {
      // Pass the normalised litres target — the service has already converted
      // any amount-mode request, so the driver only deals with one unit. (A sum
      // dose passes the amount instead; see above.)
      await active.driver.startFill(
        asSum
          ? { amount: sumAmount, pricePerLiter: ppl, sumDose: true }
          : { liters: litersTarget, pricePerLiter: ppl },
      );
    } catch (e: any) {
      // Driver-level preconditions (already filling, not connected, …) are
      // client-actionable — surface as 400 so the UI shows the message, not 500.
      throw new BadRequestException(e?.message ?? "Quyishni boshlab bo'lmadi");
    }

    return {
      columnId: col.id,
      ok: true,
      pricePerLiter: ppl,
      litersTarget: litersTarget ?? null,
      amountTarget: opts.amount ?? null,
      sumDose: asSum,
    };
  }

  /** Toast the dashboard when a column's pump price differs from the settings
   *  price — surfaces a pump that setPriceAll didn't sync (or a bad price read),
   *  so the operator re-pushes the price (never silently masked). Throttled:
   *  emit on the match→mismatch transition, re-emit at most every 5 min while it
   *  persists; also logged. Detached from the tick stream. */
  private async checkPriceMismatch(
    column: { id: string; number: number },
    driver: { pumpPrice: number },
    key: string,
  ): Promise<void> {
    const now = Date.now();
    const st = this.priceCheck.get(key) ?? { at: 0, mismatched: false, emittedAt: 0 };
    if (now - st.at < 10_000) return; // check at most once / 10s per column
    st.at = now;
    this.priceCheck.set(key, st);

    const pumpPrice = Math.round(Number(driver.pumpPrice));
    if (pumpPrice <= 0) return; // pump price not known yet (no idle poll seen)

    const settingsPrice = await this.priceFor(column.id);
    if (settingsPrice <= 0) return; // price not set → nothing to compare

    const mismatched = pumpPrice !== settingsPrice;
    if (mismatched && (!st.mismatched || now - st.emittedAt > 5 * 60_000)) {
      this.realtime.emitColumn(column.id, 'price-mismatch', {
        columnNumber: column.number,
        pumpPrice,
        settingsPrice,
      });
      // Durable cloud-facing alert for the CEO panel's notification feed, fired on
      // the SAME cadence as the toast (transition + 5-min re-emit). raise() is
      // deduped (one open row per column → no spam) and re-firing self-heals a
      // raise swallowed on the first transition. Fire-and-forget: never blocks the tick.
      void this.alerts
        .raise({
          type: 'price_mismatch',
          severity: 'warn',
          columnId: column.id,
          columnNumber: column.number,
          context: { columnNumber: column.number, pumpPrice, settingsPrice },
          detail: `column ${column.number} price mismatch: pump=${pumpPrice} vs settings=${settingsPrice}`,
        })
        .catch((e) => this.log.warn(`price_mismatch alert raise failed: ${e?.message ?? e}`));
      st.emittedAt = now;
      this.log.warn(
        `column ${column.number} price mismatch: pump=${pumpPrice} vs settings=${settingsPrice} — re-push the price`,
      );
    } else if (!mismatched && st.mismatched) {
      // Prices realigned → resolve the open alert so it drops out of the panel's
      // active count. Deduped resolve is a no-op if none is open.
      void this.alerts
        .resolve({ type: 'price_mismatch', columnId: column.id })
        .catch((e) => this.log.warn(`price_mismatch alert resolve failed: ${e?.message ?? e}`));
    }
    st.mismatched = mismatched;
  }

  async stopFilling(columnId: string) {
    const a = this.drivers.get(this.dkey(columnId));
    if (!a) throw new BadRequestException('Kolonka ulanmagan');
    const wasFilling = (a.driver as any).state === 'filling';
    try {
      await a.driver.stop('manual_stop');
    } catch (e: any) {
      // The pump did not obey — say so instead of showing the column as stopped.
      throw new BadRequestException(`To'xtatib bo'lmadi: ${e?.message ?? e}. Pistoletni joyiga iling va qayta urining`);
    }
    // Stopped before the fill began and the driver took the release back: the
    // order is void. (A driver that keeps the dose armed keeps its order too.)
    const onTablo = a.driver.hasFillOnTablo;
    if (!wasFilling && !a.driver.doseArmed && !onTablo) {
      a.litersTarget = null;
      a.fullFill = false;
    }
    // Recovery path: if the driver was already idle (e.g. fill auto-completed
    // but a previous bug left the DB stuck on "filling"), force the column
    // row back to idle here so the dashboard recovers immediately.
    if (!wasFilling) {
      await this.runWrite(columnId, () =>
        this.repo.update(
          { id: columnId },
          // A fill that had only just begun is stopped and still waits for Sbros:
          // its litres stay on the card.
          { status: 'idle', ...(onTablo ? {} : { liveLiters: 0, liveAmount: 0 }), lastSeenAt: new Date() },
        ),
      );
      if (!onTablo) this.realtime.emitColumn(columnId, 'tick', { liters: 0, amount: 0, state: 'idle' });
    }
    // EventEmitter.emit() does not await async handlers, so we must wait for
    // the per-column write queue to drain before returning. Otherwise the
    // HTTP response races the DB write and the client refetch may still see
    // status="filling".
    await this.writeQueues.get(this.dkey(columnId))?.catch(() => undefined);
    return { ok: true };
  }

  /** Resume a stopped-but-not-Sbros'd fill (operator pressed "Davom ettirish").
   *  Unlike startFilling, this does NOT finalise/Sbros the tablo fill — it
   *  re-issues Pusk so the SAME transaction continues. `active.*` metadata is
   *  left untouched, so the eventual Sbros records exactly one sale for the
   *  whole fill (the stop→resume cycle may repeat any number of times). */
  async resumeFilling(columnId: string) {
    const a = this.drivers.get(this.dkey(columnId));
    if (!a) throw new BadRequestException('Kolonka ulanmagan');
    // Resume is allowed for ANY fill stopped on the tablo — a full-fill (continues
    // until stop/full) OR a dosed fill stopped mid-way (the pump's own preset caps
    // it at the ordered dose, so it can't overshoot the paid amount). The driver
    // itself refuses if there's nothing to resume (no retained fill).
    try {
      await a.driver.resume();
    } catch (e: any) {
      // Driver-level preconditions (not connected, nothing on tablo, …) are
      // client-actionable — surface as 400 so the UI shows the message.
      throw new BadRequestException(e?.message ?? "Quyishni davom ettirib bo'lmadi");
    }
    await this.writeQueues.get(this.dkey(columnId))?.catch(() => undefined);
    return { ok: true };
  }

  /** Resolve which device node to actually open for a column. Returns the
   *  configured `comPort` if it's present among the live serial ports; if it's
   *  gone (re-enumerated after a replug) and EXACTLY ONE unclaimed adapter-style
   *  port is available, returns that (auto-detect). Falls back to the configured
   *  path otherwise (open will fail and the sweep retries — the "timeout" that
   *  keeps probing every 10 s until the device reappears). */
  private async resolveComPort(column: FuelColumn, tenantDb: string): Promise<string | null> {
    const configured = column.comPort;
    if (!configured) return null;
    let available: string[] = [];
    try {
      available = await this.enumeratePorts(tenantDb, column.fillialId ?? null);
    } catch {
      return configured; // can't enumerate (agent offline / no binding) — try as-is
    }
    // Configured node still present → keep using it.
    if (available.some((p) => p.toUpperCase() === configured.toUpperCase())) return configured;
    // Gone — auto-detect. Candidates: adapter-style nodes not held by ANOTHER
    // currently-connected column of the SAME tenant.
    const heldByOthers = new Set<string>();
    for (const [, a] of this.tenantDrivers()) {
      if (a.columnId !== column.id) heldByOthers.add(a.driver.session.comPort.toUpperCase());
    }
    // ...nor CONFIGURED for another active column: a neighbour whose pump is
    // momentarily off (PSU/RJ11 outage) still owns its port. Without this, bench
    // 2026-09-24: column 8 adopted column 1's COM10 during an outage, ATTACHed to
    // column 1's pump when power returned, and the DB was rewritten.
    for (const c of await this.repo.find({ where: { active: true } })) {
      if (c.id !== column.id && c.comPort) heldByOthers.add(c.comPort.toUpperCase());
    }
    const candidates = available.filter(
      (p) => /(^COM\d+$)|(\/dev\/tty(ACM|USB)\d+$)/i.test(p) && !heldByOthers.has(p.toUpperCase()),
    );
    if (candidates.length === 1) {
      this.log.log(`column ${column.number}: configured ${configured} absent — auto-detected ${candidates[0]}`);
      return candidates[0];
    }
    // 0 (device not back yet) or >1 (ambiguous) — don't guess; retry next sweep.
    return configured;
  }

  /** Enumerate serial ports for a branch: this backend host's local ports. */
  private async rawPorts(tenantDb: string, fillialId: string | null): Promise<{ path: string; desc?: string }[]> {
    // Simulated tenant: there are no real ports — offer synthetic ones so
    // the column-setup UI works unchanged.
    if (this.isSimulatedDb(tenantDb)) return this.simulatedPorts();
    const { SerialPort } = await import('serialport');
    return (await SerialPort.list()).filter((p) => !isLpgDevicePort(p)).map((p) => ({
      path: String(p.path),
      desc: (p as any).friendlyName || p.manufacturer || p.pnpId || undefined,
    }));
  }

  /** Just the port paths for a branch (used by auto-detect). */
  private async enumeratePorts(tenantDb: string, fillialId: string | null): Promise<string[]> {
    return (await this.rawPorts(tenantDb, fillialId)).map((p) => p.path);
  }

  /** List the serial ports for the column setup UI — from the branch's agent if
   *  online, else this backend host. Marks which port is already assigned. */
  async listPorts(fillialId?: string | null): Promise<{ path: string; label: string; inUse: boolean }[]> {
    let ports: { path: string; desc?: string }[] = [];
    try {
      ports = await this.rawPorts(this.actingDb(), fillialId ?? null);
    } catch (e: any) {
      this.log.warn(`listPorts failed (fillial=${fillialId ?? 'local'}): ${e.message}`);
      return [];
    }
    // Scope "in use" to THIS branch — each fillial is a separate station with its
    // own ports (a SIM1/COM5 on branch A is a different device than on branch B),
    // so another branch's columns must not mark this branch's ports as taken.
    const assigned = new Set(
      (await this.repo.find({ where: { ...fillialWhere(), active: true } })).map((c) => c.comPort.toUpperCase()),
    );
    return ports
      .map((p) => ({
        path: p.path,
        label: p.desc ? `${p.path} — ${p.desc}` : p.path,
        inUse: assigned.has(p.path.toUpperCase()),
      }))
      .sort((a, b) => a.path.localeCompare(b.path, undefined, { numeric: true }));
  }

  /** Open a TEMPORARY driver on a port no live column holds — what the probes
   *  (testConnection / sbrosViaPort) run on. Same adapter and same guarded
   *  operations as a live column (handshake, idle-gated two-agreeing counter
   *  read, verified Sbros), so the diagnostic paths cannot drift from the
   *  driver's field-proven rules; replaces two hand-rolled frame probes. The
   *  caller MUST close() it. Throws an operator-readable Error when the port
   *  cannot be reached (cloud mode; port won't open; no pump
   *  reply). Address 1 / 9600 baud are the probe defaults — the UI sends only
   *  the port, exactly as before. */
  private async openProbeDriver(comPort: string, target?: PortTarget): Promise<IPumpDriver> {
    if (this.cloudMode) throw new Error('the cloud host has no pump ports — port unavailable');
    const driver = await createPumpDriver({
      columnId: `probe:${comPort}`,
      comPort,
      baudRate: 9600,
      address: target?.address ?? 1,
      protocol: target?.protocol ?? null,
      nozzle: 1,
    });
    await driver.open();
    return driver;
  }

  /** Does this live driver sit on `portUpper` — and, on a shared DART port,
   *  at the asked address? Without a DART target any driver on the port matches
   *  (one port = one pump, the LPG edition's rule). */
  private holdsPort(a: Active, portUpper: string, target?: PortTarget): boolean {
    if (a.driver.session.comPort.toUpperCase() !== portUpper) return false;
    if (target?.protocol !== 'dart') return true;
    return a.driver.session.protocol === 'dart' && Number(a.driver.session.address) === Number(target.address ?? 1);
  }

  /** «Terminaldan quyishga ruxsat» switched on a live column (closed: read at the next open). */
  setTerminalFill(columnId: string, allowed: boolean): void {
    this.drivers.get(this.dkey(columnId))?.driver.setTerminalFill?.(allowed);
  }

  /** Which DART addresses on `comPort` answer that no active row holds yet — so a new
   *  dispenser is found without typing its address. Rows already set up are never
   *  asked: their pumps belong to their own drivers. Each address goes through
   *  testConnection(); a silent one takes ~4 s, hence several at a time. */
  async scanDartAddresses(comPort: string): Promise<{
    used: number[];
    found: Array<{ address: number; lifetimeLiters: number | null }>;
  }> {
    const up = String(comPort ?? '').trim().toUpperCase();
    if (!up) throw new BadRequestException('COM port tanlanmagan');
    const onPort = (await this.repo.find({ where: { active: true } })).filter((c) => c.comPort?.toUpperCase() === up);
    if (onPort.some((c) => c.protocol !== 'dart')) throw new BadRequestException(`com_port_in_use:${onPort.map((c) => c.number).join(', ')}`);
    // Asking silent addresses takes line time a running fill needs.
    const busy = this.tenantDrivers().filter(([, a]) => a.driver.session.comPort.toUpperCase() === up && a.driver.state === 'filling');
    if (busy.length) throw new BadRequestException(`dart_scan_busy:${busy.map(([, a]) => a.columnNumber).join(', ')}`);
    const used = [...new Set(onPort.map((c) => Number(c.deviceAddress)))].sort((x, y) => x - y);
    const queue = Array.from({ length: 32 }, (_, i) => i + 1).filter((n) => !used.includes(n));
    const found: Array<{ address: number; lifetimeLiters: number | null }> = [];
    const worker = async () => {
      for (let address = queue.shift(); address !== undefined; address = queue.shift()) {
        const r = await this.testConnection(comPort, { protocol: 'dart', address });
        if (r.responded) found.push({ address, lifetimeLiters: r.lifetimeLiters ?? null });
      }
    };
    await Promise.all(Array.from({ length: 10 }, worker));
    found.sort((x, y) => x.address - y.address);
    this.log.log(`DART scan on ${comPort}: in use ${used.join(', ') || '—'}; found ${found.map((f) => f.address).join(', ') || 'nothing new'}`);
    return { used, found };
  }

  /** Connection test: send a "current state" poll to the pump on a COM
   *  port and report whether it replied. A live column holding the port
   *  answers through its own driver; otherwise a TEMPORARY driver is opened on
   *  the port (openProbeDriver) — either way the same guarded driver
   *  operations run, no hand-rolled frames. */
  async testConnection(
    comPort: string,
    target?: PortTarget,
  ): Promise<{
    responded: boolean;
    code?: string;
    codeName?: string;
    lifetimeLiters?: number | null;
    error?: string;
    /** The USB dongle behind the port (HELLO), when it is one. */
    dongle?: { serial: string; firmware: string };
  }> {
    const up = comPort.toUpperCase();
    // Simulated tenant: the virtual pump always "responds" at clean idle. If the
    // column is already open this falls through to the live-driver path below;
    // for an unsaved column being set up it short-circuits here so the UI's
    // "test connection" succeeds without any real port/agent.
    if (this.isSimulatedDb(this.actingDb()) && !this.tenantDrivers().some(([, a]) => a.driver.session.comPort.toUpperCase() === up)) {
      return { responded: true, code: StatusCode.SbrosDozyNet, codeName: CODE_NAMES[StatusCode.SbrosDozyNet], lifetimeLiters: 0 };
    }
    const live = this.tenantDrivers().find(([, a]) => this.holdsPort(a, up, target))?.[1].driver;
    let driver: IPumpDriver;
    if (live) {
      driver = live;
    } else {
      try {
        driver = await this.openProbeDriver(comPort, target);
      } catch (e: any) {
        return { responded: false, error: e.message };
      }
    }
    try {
      const t = await driver.test();
      if (!t.responded) return { ...t, lifetimeLiters: null };
      // Read the pult 902 — but ONLY when the pump is in clean idle (code 05 =
      // SbrosDozyNet: Sbros done, no dose). In code 04/07 (a fill just stopped
      // but Sbros not yet pressed) the counter register echoes the LAST-FILL
      // volume instead of the lifetime, so a read here would surface the last
      // sale's litres, not the 902. readCounters() re-checks that gate on the
      // wire and requires two agreeing samples (counters.ts).
      // NB: 902 is taken from the precise lifetime register (shiftLiters) — on
      // this firmware it holds centilitre resolution (e.g. 356.57), whereas the
      // alternate register returns the same total rounded to whole L (356.00).
      let lifetimeLiters: number | null = null;
      if (t.code === StatusCode.SbrosDozyNet && driver.state !== 'filling') {
        const r = await driver.readCounters().catch(() => null);
        lifetimeLiters = r?.shiftLiters ?? null;
      }
      return { ...t, lifetimeLiters };
    } finally {
      if (!live) await driver.close().catch(() => undefined);
    }
  }
  /** Diagnostic HARD RESET by COM port — the edit-modal «Sbros» button. Sibling
   *  of testConnection(): it works on the SELECTED port, so it succeeds wherever
   *  the connection test does (both use the same probe transport). Two paths,
   *  same as testConnection:
   *   1) a live column already holds the port → drive its full guarded sbros
   *      (settles any fill on the tablo, same as the dashboard «Sbros»);
   *   2) port not open → a temporary probe sends a wire-verified Sbros (Sbros →
   *      Ostanov if the pump is running → Test must read clean idle 05), a PURE
   *      hardware reset with no sale.
   *  columns.write (a config/maintenance action, like test-connection). */
  async sbrosViaPort(
    comPort: string,
    target?: PortTarget,
  ): Promise<{ ok: boolean; code?: string; recovered: boolean; hadFill: boolean }> {
    const up = (comPort ?? '').toUpperCase();
    if (!up) throw new BadRequestException('COM port tanlanmagan');

    // 1) A live column already holds this port → its full guarded sbros. Refuse
    //    while it is ACTIVELY pumping (never disrupt a live dispense), matching
    //    the dashboard sbros guard.
    for (const [key, a] of this.tenantDrivers()) {
      if (this.holdsPort(a, up, target)) {
        if (a.driver.liveState === 'filling') {
          throw new BadRequestException(
            "Kolonkada quyish ketyapti — avval to'xtating yoki doza tugashini kuting",
          );
        }
        const r = await a.driver.sbros();
        await this.writeQueues.get(key)?.catch(() => undefined);
        if (!r.ok) {
          throw new BadRequestException(`Sbros tasdiqlanmadi (${r.error ?? `code=${r.code ?? '—'}`})`);
        }
        return { ok: true, code: r.code, recovered: !!r.recovered, hadFill: !!r.hadFill };
      }
    }

    // 2) Port not open by any column → a TEMPORARY driver (openProbeDriver) and
    //    its wire-VERIFIED sbros — the driver's own rule (Sbros → Ostanov if
    //    the pump answers RUNNING → a confirming Test must read clean idle 05,
    //    bounded cycles). A pure hardware reset: nothing listens to the
    //    temporary driver, so no sale can be recorded from it.
    let driver: IPumpDriver;
    try {
      driver = await this.openProbeDriver(comPort, target);
    } catch (e: any) {
      throw new BadRequestException(e.message);
    }
    try {
      const r = await driver.sbros();
      if (!r.ok) {
        throw new BadRequestException(`Sbros tasdiqlanmadi (${r.error ?? `code=${r.code ?? 'javob yo‘q'}`})`);
      }
      return { ok: true, code: r.code, recovered: !!r.recovered, hadFill: false };
    } finally {
      await driver.close().catch(() => undefined);
    }
  }

  /** Reset a column to idle (a verified Sbros). The driver emits a
   *  'completed' for any fill on the tablo, which is where the transaction sale
   *  is recorded + the 902 baseline advanced (see the 'completed' handler). Lost
   *  fuel is NOT detected per-Sbros anymore — only across disconnect windows on
   *  reconnect — so this method just performs the reset. */
  async sbros(
    columnId: string,
    patch?: {
      paymentMethod?: 'cash' | 'card' | 'click' | 'payme' | 'oson' | 'humo' | 'transfer' | 'debt';
      clientId?: string | null;
      vehiclePlate?: string | null;
      payments?: PaymentLine[] | null;
    },
    /** AutoSbrosService only: marks the resulting completion as an auto-save after N minutes. */
    opts?: { autoMinutes?: number },
  ) {
    const key = this.dkey(columnId);
    const a = this.drivers.get(key);
    if (!a) throw new BadRequestException('Kolonka ulanmagan');
    // A pult (keypad) fill actively pumping has nothing staged to save yet — its
    // sale books at ITS Sbros. Refuse instead of racing the running pump (the
    // firmware ignores a mid-Pusk Sbros anyway; verified on the bench).
    if ((a.driver as any).liveState === 'filling' && (a.driver as any).isPultFill) {
      throw new BadRequestException(
        "Kolonkada pult orqali quyish ketyapti — u tugagach (Sbros) o'zi saqlanadi",
      );
    }
    // An ERP fill actively PUMPING is never a legitimate save target either —
    // a save always refers to a fill retained on the tablo. Letting it through
    // would Ostanov a running dose mid-dispense (verifiedSbros' recovery path)
    // and book the partial litres; worse, a stale retry after a rejected save
    // could land while the NEXT order is already pumping and graft the previous
    // fill's client/payment patch onto it. Refuse; the operator stops the fill
    // first (or lets the dose finish) and saves then.
    if ((a.driver as any).liveState === 'filling') {
      throw new BadRequestException(
        "Quyish hali davom etmoqda — avval to'xtating yoki doza tugashini kuting, so'ng saqlang",
      );
    }
    // Hand the operator's final payment/client choice to the completed-handler
    // BEFORE driver.sbros() fires 'completed' (that emit is synchronous, and the
    // handler snapshots this patch inside it) — this is what makes a last-moment
    // card→debt switch, an attached client or a split land on the inserted sale,
    // for an ERP fill and a pult fill alike. Set AFTER the guards above so a
    // refused save can't graft its patch onto a fill it doesn't target.
    if (patch) {
      // Does this save actually carry operator-entered attribution? Only then may
      // it override the staged/pult values in the completed-handler (see
      // `sbrosPatch`). A bare Sbros (no body → every key undefined) stays a plain
      // pump reset. An explicit null COUNTS — it is the operator clearing a field.
      const carries =
        patch.paymentMethod !== undefined ||
        patch.clientId !== undefined ||
        patch.vehiclePlate !== undefined ||
        patch.payments !== undefined;
      a.sbrosPatch = carries ? patch : null;
    }
    // NB: the save's fields are deliberately NOT copied into `a.*` any more.
    // They used to be — and that welded the operator's client/plate/tender onto
    // the COLUMN, because the only thing that clears `a.*` is the completed-
    // handler's tail, which never runs when no completion follows this call: a
    // re-entered/rejected sbros(), a pump that doesn't confirm the reset, an
    // empty tablo (`hadFill === false` → no 'completed' emitted), or a handler
    // that throws on a serial hiccup. getActiveFill() then served that residue as
    // the NEXT fill's modal seed — and since a pult sale now honours the modal's
    // fields, the next customer's fuel could be booked onto the previous
    // customer's corporate account. `a.*` is written by startFilling() alone and
    // cleared by completion; the save travels only in `sbrosPatch`, which is
    // per-request and cleared in the `finally` below.
    let r: Awaited<ReturnType<typeof a.driver.sbros>>;
    a.autoSbrosMinutes = opts?.autoMinutes ?? null;
    if (!opts) {
      this.operatorSbros.add(key);
      this.setLastFill(columnId, null);
    }
    try {
      r = await a.driver.sbros();
    } finally {
      if (!opts) this.operatorSbros.delete(key);
      // One save = one consumption. The 'completed' emit is synchronous inside
      // driver.sbros(), so the handler has already snapshotted the patch by now.
      a.sbrosPatch = null;
      a.autoSbrosMinutes = null;
    }
    if (!r.ok) {
      // The pump did NOT confirm a clean reset: the fill is still on the tablo,
      // no sale was recorded, and the staged order badge must survive so the
      // operator retries. Surface a clear, actionable error instead of the old
      // silent false success (stale-dose incident).
      await this.writeQueues.get(key)?.catch(() => undefined);
      throw new BadRequestException(
        `Sbros tasdiqlanmadi (${r.error ?? `code=${r.code ?? '—'}`}) — qayta urinib ko'ring`,
      );
    }
    // The tablo is reset — the staged ERP order is finished/void either way.
    // Belt to the completion handler's early clear (that handler can die on a
    // mid-cleanup serial hiccup, leaving the "Buyurtma" badge to resurface on
    // the next /columns refetch).
    a.litersTarget = null;
    a.fullFill = false;
    // Wait for the idle tick's DB write to land before responding.
    await this.writeQueues.get(key)?.catch(() => undefined);
    return r;
  }

  /** Preview-arm a dose by liters so the pump's tablo shows the preset — the
   *  modal's live «limit yukla» as the operator types (debounced client-side).
   *  No fill is started; see IPumpDriver.previewLoadLiters. */
  async previewLoad(columnId: string, liters: number) {
    const a = this.drivers.get(this.dkey(columnId));
    if (!a) throw new BadRequestException('Kolonka ulanmagan');
    return a.driver.previewLoadLiters(Number(liters));
  }

  /** The same live preview when the operator types a SUM (protocol v1.3). The pump
   *  shows the sum as a sum dose under exactly the conditions startFilling() uses for
   *  a sum order; under any other it shows the litres the sum buys — floored to
   *  1 ml, the litres startFilling() and the dialog compute — as before. */
  async previewLoadAmount(columnId: string, amount: number) {
    const a = this.drivers.get(this.dkey(columnId));
    if (!a) throw new BadRequestException('Kolonka ulanmagan');
    const settings = await this.settings.get();
    const ppl = await this.priceFor(columnId);
    const som = Math.round(Number(amount));
    if (!(ppl > 0) || !(som > 0)) return { ok: false, error: 'amount and price must be > 0' };
    const wirePrice = Math.round(Number(a.driver.pumpPrice));
    const asSum =
      settings.sumDoseEnabled === true &&
      som === Number(amount) &&
      som <= 999999 &&
      a.driver.sumDoseSupported &&
      wirePrice > 0 &&
      wirePrice === ppl;
    if (asSum) return a.driver.previewLoadAmount(som, ppl);
    return a.driver.previewLoadLiters(litersForSum(som, ppl));
  }

  /** Clear a preview-armed dose (НАБОР exit / «to'liq quyish» toggle) — a plain
   *  wire Sbros with NO sale recorded. */
  async clearLoad(columnId: string) {
    const a = this.drivers.get(this.dkey(columnId));
    if (!a) throw new BadRequestException('Kolonka ulanmagan');
    return a.driver.previewClear();
  }

  /** Put the last fill on the column's card / take it off. Nothing goes to the pump —
   *  the card's «Sbros» must not take back a release the next customer already has. */
  setLastFill(columnId: string, fill: LastFill | null): void {
    const key = this.dkey(columnId);
    if (!fill && !this.lastFills.has(key)) return;
    if (fill) this.lastFills.set(key, fill);
    else this.lastFills.delete(key);
    this.realtime.emitColumn(columnId, 'last-fill', { fill });
  }

  /** column id → local-button mode (111 / 222 / 333) the pump last reported, for
   *  every live column of the acting tenant — the Columns page row badge. Read
   *  from the regular poll reply (no extra wire traffic); null = unknown.
   *  `supported` = the attached dongle's firmware can run the command (fw 0.04+). */
  listButtonModes(): Record<string, { mode: ButtonMode | null; supported: boolean }> {
    const out: Record<string, { mode: ButtonMode | null; supported: boolean }> = {};
    for (const [, a] of this.tenantDrivers()) {
      out[a.columnId] = { mode: a.driver.buttonMode, supported: a.driver.buttonModeSupported };
    }
    return out;
  }

  /** column id → protocol v1.3 / v1.5 state for every live column of the acting tenant: the
   *  operator's dose as the device last told it (null = none, or a device without the
   *  OPERATOR_DOSE capability), whether the device can take a sum dose (SUM_DOSE), and — v1.5 —
   *  whether it can read / reset the pult's 901 (SHIFT_COUNTER) plus that counter as last read
   *  (null = not read since the last fill / connect). Capability bits only: the К ПК dongle
   *  also fills `shiftVolumeLiters` (its Iskra register 12), which is NOT the pult's 901. */
  listDoseFeatures(): Record<string, DoseFeatures> {
    const out: Record<string, DoseFeatures> = {};
    for (const [key, a] of this.tenantDrivers()) {
      out[a.columnId] = {
        operatorDose: a.driver.operatorDose,
        needsOrder: a.driver.needsOrder ?? false,
        lastFill: this.lastFills.get(key) ?? null,
        sumDoseSupported: a.driver.sumDoseSupported,
        shiftCounterSupported: a.driver.shiftCounterSupported,
        shiftCounter: a.driver.shiftCounterSupported ? (this.shiftCounters.get(key) ?? null) : null,
      };
    }
    return out;
  }

  /** v1.5 — the pult's 901 (shift litres) for the Columns page «Ko'rish»: one READ_COUNTERS with the
   *  901 flag, at clean idle only (the pult's 901 key exists on its idle screen; the device refuses
   *  otherwise, and so does this method before anything goes out). Refusals are stable codes the
   *  frontend localizes (errors.*). */
  async readShiftCounter(columnId: string): Promise<{ columnId: string; columnNumber: number; liters: number; at: string }> {
    const key = this.dkey(columnId);
    const a = this.drivers.get(key);
    if (!a) throw new BadRequestException('column_not_connected');
    if (!a.driver.shiftCounterSupported) throw new BadRequestException('dongle_firmware_outdated');
    if (!a.driver.cleanIdle || this.saleBookingInFlight(columnId)) throw new BadRequestException('column_not_idle');
    const r = await a.driver.readCounters({ shiftCounter: true });
    if (r.error) {
      this.log.warn(`column ${a.columnNumber}: pult 901 read failed (${r.error})`);
      throw new BadRequestException(/not (at clean )?idle|left clean idle/i.test(r.error) ? 'column_not_idle' : 'pump_no_reply');
    }
    if (r.shiftVolumeLiters == null) {
      // The 902 answered but the 901 view gave nothing — the pult was not on its idle screen, or
      // the column stayed silent on the view; the request itself never fails for that
      // (PROTOCOL-A5 §18), so it is not "no reply": its own code, its own text.
      this.log.warn(`column ${a.columnNumber}: the pult gave no 901 (present without bit 2)`);
      throw new BadRequestException('shift_counter_unavailable');
    }
    const v = { liters: r.shiftVolumeLiters, at: new Date().toISOString() };
    this.shiftCounters.set(key, v);
    return { columnId, columnNumber: a.columnNumber, ...v };
  }

  /** v1.5 — the pult's 901 → 0 from the Columns page (the operator confirmed there). The same
   *  guards as the read; the device re-checks idle, and the pult itself takes the key on its idle
   *  screen only. Logs the litres the counter had. */
  async resetShiftCounter(columnId: string): Promise<{ columnId: string; columnNumber: number; ok: true; litersBefore: number | null }> {
    const key = this.dkey(columnId);
    const a = this.drivers.get(key);
    if (!a) throw new BadRequestException('column_not_connected');
    if (!a.driver.shiftCounterSupported) throw new BadRequestException('dongle_firmware_outdated');
    if (!a.driver.cleanIdle || this.saleBookingInFlight(columnId)) throw new BadRequestException('column_not_idle');
    const r = await a.driver.resetShiftCounter();
    if (r.error === 'unsupported') throw new BadRequestException('dongle_firmware_outdated');
    if (r.error === 'not_connected') throw new BadRequestException('column_not_connected');
    if (r.error === 'not_idle' || r.reason === 1) throw new BadRequestException('column_not_idle');
    if (!r.ok) {
      this.log.warn(`column ${a.columnNumber}: pult 901 reset NOT confirmed (reason ${r.reason ?? '—'}, ${r.error ?? '—'})`);
      this.shiftCounters.delete(key);
      throw new BadRequestException('pump_no_reply');
    }
    this.log.log(`column ${a.columnNumber}: the pult's 901 reset to 0 (was ${r.litersBefore ?? '?'} L)`);
    this.shiftCounters.set(key, { liters: 0, at: new Date().toISOString() });
    return { columnId, columnNumber: a.columnNumber, ok: true, litersBefore: r.litersBefore };
  }

  /** Pre-flight for the Columns page 111/222/333 modal (its idle validation
   *  before the confirm popup): connection, FSM idle with no sale still being
   *  booked, and the current mode, from the live driver — no wire traffic.
   *  setButtonMode re-checks on the wire regardless. */
  buttonModeStatus(columnId: string): { connected: boolean; idle: boolean; mode: ButtonMode | null; supported: boolean } {
    const a = this.drivers.get(this.dkey(columnId));
    if (!a) return { connected: false, idle: false, mode: null, supported: true };
    return {
      connected: true,
      idle: a.driver.cleanIdle && !this.saleBookingInFlight(columnId),
      mode: a.driver.buttonMode,
      supported: a.driver.buttonModeSupported,
    };
  }

  /** A 'completed' handler is still booking this column's sale — its 902 reads
   *  run for a few seconds after the FSM is already idle, and a button-mode
   *  Sbros in that window can re-open the firmware's post-Sbros "902 reads 0"
   *  window (see readTrustedCounter). */
  saleBookingInFlight(columnId: string): boolean {
    return (this.completionsInFlight.get(this.dkey(columnId))?.size ?? 0) > 0;
  }

  /** Set a column's local-button mode — the Columns page 111/222/333, i.e. the
   *  pult's gesture over the wire. The driver sends it ONLY at clean idle (a
   *  fresh poll must read 05), never while a sale is still being booked, and
   *  confirms it from the pump's reply. Refusals are stable codes the frontend
   *  localizes (errors.*). */
  async setButtonMode(columnId: string, mode: ButtonMode) {
    const a = this.drivers.get(this.dkey(columnId));
    if (!a) throw new BadRequestException('column_not_connected');
    // fw < 0.04 has no SET_BUTTON_MODE: refuse before the driver, nothing goes to the dongle.
    if (!a.driver.buttonModeSupported) throw new BadRequestException('dongle_firmware_outdated');
    if (this.saleBookingInFlight(columnId)) throw new BadRequestException('column_not_idle');
    const r = await a.driver.setButtonMode(mode);
    if (r.error === 'unsupported') throw new BadRequestException('dongle_firmware_outdated');
    if (r.error === 'not_connected') throw new BadRequestException('column_not_connected');
    if (r.error === 'not_idle') throw new BadRequestException('column_not_idle');
    if (r.error === 'no_reply') {
      this.log.warn(`column ${a.columnNumber}: button mode ${mode} — pump did not answer (${r.detail ?? '—'})`);
      throw new BadRequestException('pump_no_reply');
    }
    if (!r.ok) {
      this.log.warn(
        `column ${a.columnNumber}: button mode ${mode} NOT confirmed — pump reports ` +
          `${r.reported ?? 'unknown'} (Err[0]=0x${r.statusByte ?? '??'})`,
      );
    }
    return { ok: r.ok, mode: r.mode, reported: r.reported, statusByte: r.statusByte ?? null };
  }

  /** Returns the metadata of the in-progress fill for a column (client,
   *  vehicle, payment), so the UI can display it after re-opening the modal. */
  getActiveFill(columnId: string) {
    const a = this.drivers.get(this.dkey(columnId));
    if (!a) return null;
    // A PULT-initiated fill can NEVER carry ERP staging — nobody ordered it from
    // the panel — so anything still in `a.*` belongs to an earlier fill. Report
    // nothing rather than let the modal seed the previous customer's client /
    // plate / tender onto it (same leftover, and the same guard, as listOrders()).
    // `source` lets the UI say WHOSE fill this is instead of inferring it.
    const isPult = !!(a.driver as any).isPultFill;
    return {
      source: isPult ? ('trk' as const) : ('pos' as const),
      clientId: isPult ? null : (a.clientId ?? null),
      vehiclePlate: isPult ? null : (a.vehiclePlate ?? null),
      paymentMethod: isPult ? null : a.paymentMethod,
      payments: isPult ? null : (a.payments ?? null),
      operatorName: isPult ? null : a.operatorName,
      // Whether this fill is a "to'liq quyish" — gates the modal's «Davom etish»
      // (resume) button, which is full-fill-only.
      fullFill: !!a.fullFill,
    };
  }

  /** The active fill ORDER (target dose) for a column, for the dashboard card —
   *  shown while the fill runs / sits on the tablo with the modal closed. The
   *  driver entry is long-lived, so we only report an order when one is actually
   *  staged (litersTarget set, or a full-fill); it's cleared at Sbros. */
  getOrder(columnId: string): { litersTarget: number | null; amount: number | null; fullFill: boolean; doseArmed: boolean } | null {
    const a = this.drivers.get(this.dkey(columnId));
    if (!a || (a.litersTarget == null && !a.fullFill)) return null;
    const litersTarget = a.litersTarget ?? null;
    return {
      litersTarget,
      amount: litersTarget != null ? Math.round(litersTarget * a.pricePerLiter) : null,
      fullFill: !!a.fullFill,
      // A loaded-but-never-flowed dose (0 L stall) — lets the card/modal surface a
      // Resume/Cancel affordance instead of a plain idle that hides the armed dose.
      doseArmed: !!(a.driver as any).doseArmed,
    };
  }

  /** column id → active order, for every column of the acting tenant. Drives the
   *  dashboard list (one merge instead of a per-card round-trip). */
  listOrders(): Record<string, { litersTarget: number | null; amount: number | null; fullFill: boolean; doseArmed: boolean }> {
    const out: Record<string, { litersTarget: number | null; amount: number | null; fullFill: boolean; doseArmed: boolean }> = {};
    for (const [, a] of this.tenantDrivers()) {
      if (a.litersTarget == null && !a.fullFill) continue;
      // A pult-initiated fill can never carry an ERP order — staging still set
      // while one runs is a stale leftover from an earlier ERP fill whose
      // completion cleanup was missed (serial dead window). Suppress it rather
      // than reviving the old "Buyurtma" badge over someone else's fill.
      // (NOT a broader is-fill-alive check: a fresh ERP order is staged 1-3 s
      // BEFORE the pump reports 'filling', and hiding it in that window would
      // blink the badge off right after start.)
      if ((a.driver as any).isPultFill) continue;
      const litersTarget = a.litersTarget ?? null;
      out[a.columnId] = {
        litersTarget,
        amount: litersTarget != null ? Math.round(litersTarget * a.pricePerLiter) : null,
        fullFill: !!a.fullFill,
        doseArmed: !!(a.driver as any).doseArmed,
      };
    }
    return out;
  }

  /** Per-column pump-price vs settings, for the dashboard's PERSISTENT price-drift
   *  check. The socket `price-mismatch` event is a one-shot the operator misses if
   *  they aren't on the dashboard when it fires; this lets the page pull the
   *  CURRENT state on load (and on a timer), so a drift (e.g. a board swap that
   *  reset the pump to 7000 while settings say 7200) is always visible. Only
   *  reports columns whose pump has actually reported a price (pumpPrice from the
   *  wire — see IPumpDriver.pumpPrice). */
  async priceStatus(): Promise<
    Array<{ columnId: string; columnNumber: number; pumpPrice: number; settingsPrice: number; mismatched: boolean }>
  > {
    const out: Array<{ columnId: string; columnNumber: number; pumpPrice: number; settingsPrice: number; mismatched: boolean }> = [];
    for (const [, a] of this.tenantDrivers()) {
      // Per nozzle: each one is compared against ITS product's price.
      const settingsPrice = await this.priceFor(a.columnId);
      const pumpPrice = Math.round(Number((a.driver as any).pumpPrice));
      out.push({
        columnId: a.columnId,
        columnNumber: a.columnNumber,
        pumpPrice,
        settingsPrice,
        mismatched: pumpPrice > 0 && settingsPrice > 0 && pumpPrice !== settingsPrice,
      });
    }
    return out;
  }

  /** Update every open driver's ledger (settings) per-liter WITHOUT touching
   *  the pump firmware — used by the PATCH /settings path, which deliberately
   *  does not push over serial. Keeps pult-fill live totals priced from
   *  settings even when the price is saved outside the price card. */
  async setLedgerPriceAll(pricePerLiter: number): Promise<void> {
    const value = Math.round(Number(pricePerLiter));
    if (!(value > 0)) return;
    const legacy = await this.legacyPricedColumnIds();
    for (const [, a] of this.tenantDrivers()) {
      if (!legacy.has(String(a.columnId))) continue;
      (a.driver as any).setLedgerPricePerLiter?.(value);
    }
  }

  /** Benzin ERP: ids of the acting branch's nozzles that have NO fuel type and
   *  therefore still price from the single Settings price. A Settings price
   *  change must reach only these — a nozzle with a product is priced by
   *  FuelService.setPrice → setPriceForColumns. */
  private async legacyPricedColumnIds(): Promise<Set<string>> {
    const rows = await this.repo
      .find({ where: { ...fillialWhere(), fuelTypeId: IsNull() }, select: ['id'] })
      .catch(() => [] as FuelColumn[]);
    return new Set(rows.map((r) => String(r.id)));
  }

  /**
   * Persist the per-liter price to every open dispenser's firmware.
   * Best-effort: failures are logged per column and never throw, so a saved
   * price is not blocked by an offline / unresponsive pump.
   */
  async setPriceAll(pricePerLiter: number): Promise<ColumnSetPriceResult[]> {
    // Benzin ERP: the Settings price belongs only to nozzles with no fuel type.
    return this.setPriceForColumns([...(await this.legacyPricedColumnIds())], pricePerLiter);
  }

  /**
   * Persist a per-liter price to the firmware of the given nozzles (those that
   * are connected). Best-effort like the LPG edition's setPriceAll: failures are
   * logged per column and never throw, so a saved price is not blocked by an
   * offline / unresponsive pump. Called with one product's nozzles by
   * FuelService.setPrice.
   */
  async setPriceForColumns(columnIds: string[], pricePerLiter: number): Promise<ColumnSetPriceResult[]> {
    // Sent RAW into the pump's 6-digit field (no ×100), exactly like trk-server.
    const value = Math.round(Number(pricePerLiter));
    const wanted = new Set(columnIds.map(String));
    const drivers = this.tenantDrivers().filter(([, a]) => wanted.has(String(a.columnId)));
    if (drivers.length === 0) {
      this.log.warn(`setPrice(${value}): none of the ${wanted.size} column(s) is open — nothing sent to hardware`);
      return [];
    }
    this.log.log(`setPrice: pushing price ${value} to ${drivers.length} column(s)`);
    const results: ColumnSetPriceResult[] = [];
    for (const [, a] of drivers) {
      // Ledger price updates even when the wire push below fails — pult-fill
      // live totals and sale rows price from settings, not the pump firmware.
      (a.driver as any).setLedgerPricePerLiter?.(value);
      try {
        const r = await a.driver.setPrice(value);
        results.push({ columnId: a.columnId, comPort: a.driver.session.comPort, ...r });
      } catch (e: any) {
        this.log.error(`setPrice failed on column ${a.columnId}: ${e.message}`);
        results.push({ columnId: a.columnId, comPort: a.driver.session.comPort, ok: false, error: e.message });
      }
    }
    return results;
  }

  /**
   * Close-shift on every open pump: the Sbros. Mirrors setPriceAll() — best-effort,
   * per-column failures logged and never thrown. v1.5: with `resetShiftCounter` a hybrid
   * pult bridge also resets the pult's own 901 (shift litres) after its Sbros — the station's
   * `shiftCounterResetOnClose` setting; devices without the capability get the plain Sbros
   * (nothing extra on the wire). The К ПК dongle's pult display is not wire-resettable
   * (see the wire spec archived in azs-erp-firmware/reference-ts/docs, §6).
   */
  async closeShiftAll(opts?: { resetShiftCounter?: boolean }): Promise<{ columnId: string; comPort: string; ok: boolean; error?: string }[]> {
    this.shiftCloseDepth++;
    try {
      return await this.closeShiftAllColumns(opts);
    } finally {
      this.shiftCloseDepth--;
    }
  }

  /** True while a shift close is resetting the pumps (closeShiftAll). */
  get shiftClosing(): boolean {
    return this.shiftCloseDepth > 0;
  }

  /** Auto-Sbros (AutoSbrosService) — a read-only view of every live column: the pump's
   *  read surface plus the staged ERP order (target, price, split) and whether a sale
   *  booking is in flight. */
  autoSbrosCandidates(): Array<{
    key: string;
    columnId: string;
    columnNumber: number;
    driver: IPumpDriver;
    litersTarget: number | null;
    fullFill: boolean;
    pricePerLiter: number;
    payments: PaymentLine[] | null;
    bookingInFlight: boolean;
  }> {
    return [...this.drivers.entries()].map(([key, a]) => ({
      key,
      columnId: a.columnId,
      columnNumber: a.columnNumber,
      driver: a.driver,
      litersTarget: a.litersTarget ?? null,
      fullFill: !!a.fullFill,
      pricePerLiter: Number(a.pricePerLiter) || 0,
      payments: a.payments ?? null,
      bookingInFlight: (this.completionsInFlight.get(key)?.size ?? 0) > 0,
    }));
  }

  private async closeShiftAllColumns(opts?: { resetShiftCounter?: boolean }): Promise<{ columnId: string; comPort: string; ok: boolean; error?: string }[]> {
    const drivers = this.tenantDrivers();
    if (drivers.length === 0) {
      this.log.warn('closeShiftAll: no open columns — nothing sent to hardware');
      return [];
    }
    this.log.log(`closeShiftAll: resetting ${drivers.length} column(s)`);
    // Run Sbros for every column in parallel with a per-column cap so a single
    // unresponsive pump can't stall the whole shift-close path. v1.5: the hybrid's
    // 901 reset adds ≈ 1–1.5 s after the Sbros, so the cap grows with it.
    const capMs = opts?.resetShiftCounter ? 7000 : 4500;
    const closeOne = (qkey: string, a: Active) =>
      Promise.race<{ columnId: string; comPort: string; ok: boolean; error?: string }>([
        a.driver
          .closeShift(opts)
          .then(async (r) => {
            await this.writeQueues.get(qkey)?.catch(() => undefined);
            if (r.ok) {
              // v1.5: the pult's 901 was reset (or the device said why not — its LOG 50): forget
              // the cached value, the Columns page reads it again on request.
              if (opts?.resetShiftCounter) this.shiftCounters.delete(qkey);
              // The tablo was reset. A fill with litres books via its
              // `completed` (which also voids staging); a 0 L armed order has
              // no completion — void its staging here or its "Buyurtma" badge
              // survives the shift close as a ghost. Display-only fields.
              a.litersTarget = null;
              a.fullFill = false;
            }
            return {
              columnId: a.columnId,
              comPort: a.driver.session.comPort,
              ok: r.ok,
              error: r.error,
            };
          })
          .catch((e: any) => ({
            columnId: a.columnId,
            comPort: a.driver.session.comPort,
            ok: false,
            error: e.message,
          })),
        // 4.5 s per-column cap (7 s with the 901 reset) — closeShift() now retries the Sbros up to 3× on
        // this intermittently-unresponsive pump, so allow room for those attempts
        // before giving up. Columns run in parallel, so total ≈ slowest column.
        new Promise<{ columnId: string; comPort: string; ok: boolean; error?: string }>((resolve) =>
          setTimeout(
            () =>
              resolve({
                columnId: a.columnId,
                comPort: a.driver.session.comPort,
                ok: false,
                error: 'timeout',
              }),
            capMs,
          ),
        ),
      ]);
    return Promise.all(drivers.map(([qkey, a]) => closeOne(qkey, a)));
  }

  /**
   * Read pult counters for every active column AND compute the per-shift
   * "virtual" counter for the operator's dashboard:
   *
   *   shiftLitersVirtual = currentLifetime - shift.pultCountersAtOpen[colId]
   *
   * The pump's wire counter cannot be reset (hardware limit, see
   * the archived wire spec §6), so we fake the "0 at shift open" behaviour by
   * subtracting the snapshot taken when ShiftsService.open() ran. Each new
   * shift therefore starts at 0 on the dashboard; the lifetime counter (902)
   * still shows the monotonic wire total.
   *
   * Best-effort: per-column errors do not throw. Columns whose status is
   * 'filling' are skipped — the vendor warns counter reads cause a brief TRK
   * display reset, which would be jarring mid-fill. Returns a per-column array
   * in column-number order.
   */
  async readCountersAll(): Promise<
    {
      columnId: string;
      columnNumber: number;
      comPort: string;
      /** Diagnostic: the ALT (whole-litre) lifetime register —
       *  same physical counter as `lifetimeLiters` but rounded to whole L
       *  (decimals lost on the wire). Surfaced for diagnostics only; the
       *  dashboard's 902 cell uses `lifetimeLiters` (precise). The legacy
       *  field name is kept so older callers don't break. */
      shiftLiters: number | null;
      /** `currentLifetime − shift.pultCountersAtOpen[colId]` — the dispensed
       *  litres in the current open shift on this column. This is what the
       *  dashboard 901 cell renders, since neither lifetime register returns
       *  a real shift counter. `null` if no shift is open or no baseline was
       *  captured for this column. */
      shiftLitersVirtual: number | null;
      /** Σ this column's sale litres for the CURRENT operator in the open shift.
       *  DB-sourced (always available, even when the pump is offline/filling) and
       *  resets to 0 on every operator handover + shift close — the dashboard's
       *  "Smena (operator)" figure. */
      shiftOperatorLiters: number | null;
      /** TRUE hardware shift counter (the per-shift register, in L) — exactly
       *  what the pult's 901 "smena" display shows. Self-clears on each Sbros. */
      shiftHardwareLiters: number | null;
      /** Hardware lifetime counter (the alternate lifetime register, in L) — the pult 902. */
      lifetimeLiters: number | null;
      /** Hardware dispense count (the dispense-count register) — total number of completed
       *  fills the pump has tracked. Surfaced on the dashboard as the
       *  per-column transaction counter. */
      totalCount: number | null;
      skipped?: 'filling';
      error?: string;
    }[]
  > {
    const columns = await this.repo.find({ where: { active: true } });
    // Pull the current open shift's per-column baselines for the virtual
    // computation. A null shift means there's no open shift — virtual = null
    // (operator hasn't started counting yet).
    const openShiftId = await this.shifts.getCurrentOpenShiftId().catch(() => null);
    const openShift = openShiftId ? await this.shifts.get(openShiftId).catch(() => null) : null;
    const baselines: Record<string, number> = openShift?.pultCountersAtOpen ?? {};
    // Fallback path for shifts opened without a captured baseline (the column
    // was offline at shift-open, or the snapshot feature was added later):
    // sum this column's sales for the shift and use THAT as the smena value.
    // Less accurate than the wire delta — misses any pult-init fill that hasn't
    // been wire-gap reconciled yet — but always available, and matches what
    // the user sees in the Sales table.
    const salesPerColumn = await this.sales
      .litersByColumnForShift(openShiftId)
      .catch(() => ({}) as Record<string, number>);
    // Per-operator sale totals for the "Smena (operator)" figure — resets to 0
    // at every handover (the on-duty operator changes) and at shift close.
    const openOperatorId = openShift?.currentOperatorId ?? openShift?.openedById ?? null;
    const operatorSalesPerColumn = await this.sales
      .litersByColumnForShift(openShiftId, openOperatorId)
      .catch(() => ({}) as Record<string, number>);
    const opLiters = (colId: string): number | null =>
      openShiftId ? +Number(operatorSalesPerColumn[colId] ?? 0).toFixed(3) : null;

    const out: {
      columnId: string;
      columnNumber: number;
      comPort: string;
      shiftLiters: number | null;
      shiftLitersVirtual: number | null;
      shiftOperatorLiters: number | null;
      shiftHardwareLiters: number | null;
      lifetimeLiters: number | null;
      totalCount: number | null;
      skipped?: 'filling';
      error?: string;
    }[] = [];
    for (const c of columns) {
      const a = this.drivers.get(this.dkey(c.id));
      const base = { columnId: c.id, columnNumber: c.number, comPort: c.comPort ?? '' };
      if (!a) {
        out.push({
          ...base,
          shiftLiters: null,
          shiftLitersVirtual: null,
          shiftOperatorLiters: opLiters(c.id),
          shiftHardwareLiters: null,
          lifetimeLiters: null,
          totalCount: null,
          error: 'not connected',
        });
        continue;
      }
      if ((a.driver as any).state === 'filling') {
        out.push({
          ...base,
          shiftLiters: null,
          shiftLitersVirtual: null,
          shiftOperatorLiters: opLiters(c.id),
          shiftHardwareLiters: null,
          lifetimeLiters: null,
          totalCount: null,
          skipped: 'filling',
        });
        continue;
      }
      try {
        const r = await a.driver.readCounters();
        const baseline = baselines[c.id];
        // 902 = the precise lifetime. On this firmware the precise register
        // (shiftLiters) holds centilitre resolution (e.g. 356.57), whereas the
        // alternate one returns the same total rounded to whole L (356.00).
        const lifetime = r.shiftLiters ?? r.lifetimeLiters;
        // Anti-tamper: continuous board-swap monitoring on each dashboard poll.
        await this.checkDeviceIntegrity(c.id, c.number, lifetime);
        let virtual: number | null = null;
        if (lifetime != null && baseline != null) {
          virtual = +(Number(lifetime) - Number(baseline)).toFixed(3);
          // Guard: a negative delta means the pump was power-cycled (counter
          // reset on reboot) between shift open and now. Show 0 rather than a
          // misleading negative; the wire-gap reconcile will create a Sale to
          // explain the discontinuity.
          if (virtual < 0) virtual = 0;
        } else if (openShiftId && salesPerColumn[c.id] != null) {
          // No wire baseline — fall back to sales total. Common case when the
          // shift was opened before the column connected, or before the
          // baseline-snapshot feature existed.
          virtual = +Number(salesPerColumn[c.id]).toFixed(3);
        }
        out.push({
          ...base,
          shiftLiters: r.shiftLiters,
          shiftLitersVirtual: virtual,
          shiftOperatorLiters: opLiters(c.id),
          shiftHardwareLiters: r.shiftVolumeLiters,
          lifetimeLiters: lifetime,
          totalCount: r.totalCount,
          error: r.error,
        });
      } catch (e: any) {
        this.log.warn(`readCounters failed on column ${c.id}: ${e.message}`);
        out.push({
          ...base,
          shiftLiters: null,
          shiftLitersVirtual: null,
          shiftOperatorLiters: opLiters(c.id),
          shiftHardwareLiters: null,
          lifetimeLiters: null,
          totalCount: null,
          error: e.message,
        });
      }
    }
    out.sort((a, b) => a.columnNumber - b.columnNumber);
    return out;
  }

  /** Single-column pult 902 (lifetime L) read — the on-demand path the dashboard
   *  card / fill modal use. Fetched ONCE when a column is at clean idle (902 only
   *  changes after a fill, and the pump REFUSES a counter read unless idle), then
   *  re-read when the column returns to idle after a fill. No polling. Returns a
   *  null lifetime with `skipped:'filling'` mid-fill, or an `error` when
   *  disconnected — the UI keeps its last value in either case. */
  async readCounterOne(columnId: string): Promise<{
    columnId: string;
    columnNumber: number;
    lifetimeLiters: number | null;
    totalCount: number | null;
    skipped?: 'filling';
    error?: string;
  }> {
    const c = await this.repo.findOne({ where: { id: columnId } });
    const base = { columnId, columnNumber: c?.number ?? 0 };
    const a = this.drivers.get(this.dkey(columnId));
    if (!a) return { ...base, lifetimeLiters: null, totalCount: null, error: 'not connected' };
    if ((a.driver as any).state === 'filling')
      return { ...base, lifetimeLiters: null, totalCount: null, skipped: 'filling' };
    try {
      const r = await a.driver.readCounters();
      // 902 = precise lifetime: shiftLiters holds it at centilitre resolution;
      // lifetimeLiters is the same total rounded to whole L.
      const lifetime = r.shiftLiters ?? r.lifetimeLiters;
      // Anti-tamper board-swap monitoring — same as the batch counters path.
      await this.checkDeviceIntegrity(columnId, base.columnNumber, lifetime);
      return { ...base, lifetimeLiters: lifetime, totalCount: r.totalCount, error: r.error };
    } catch (e: any) {
      this.log.warn(`readCounterOne failed on column ${columnId}: ${e.message}`);
      return { ...base, lifetimeLiters: null, totalCount: null, error: e.message };
    }
  }

  /** DIAGNOSTIC: dump every counter register raw for ONE column, so the operator
   *  can match a register to the pult's physical 901 (smena) / 902 (umrbod)
   *  display on a live pump. Returns the column number + the driver's per-magic
   *  probe. Throws if the column isn't connected. */
  async readCounterRegisters(columnId: string) {
    const a = this.drivers.get(this.dkey(columnId));
    if (!a) throw new BadRequestException('Kolonka ulanmagan');
    const col = await this.repo.findOne({ where: { id: columnId } });
    const diag = await a.driver.readCounterRegisters();
    return { columnId, columnNumber: col?.number ?? 0, ...diag };
  }

  /** Read the pump's lifetime counter and persist it on the column row. The
   *  saved value is the baseline for the next wire-gap reconcile and for the
   *  shift snapshot at open/close. No-op if the column isn't connected or the
   *  read fails (a transient pump-busy state, for example). */
  async refreshLifetimeSnapshot(columnId: string): Promise<number | null> {
    const a = this.drivers.get(this.dkey(columnId));
    if (!a) return null;
    // Don't disturb the pump display mid-fill (vendor warning — counter reads
    // briefly flash the TRK tablo). Snapshot only when the pump is idle.
    if ((a.driver as any).state === 'filling') return null;
    try {
      // Trust-filtered: never persist a firmware garbage read as the baseline.
      const value = await this.readTrustedCounter(columnId, a.driver);
      if (value == null) return null;
      await this.runWrite(columnId, () =>
        this.repo.update({ id: columnId }, { lastLifetimeCounterL: value, lastLifetimeCounterAt: new Date() }),
      );
      return value;
    } catch (e: any) {
      this.log.warn(`refreshLifetimeSnapshot column ${columnId}: ${e.message}`);
      return null;
    }
  }

  /** Wire-gap reconciliation result. `outcome` makes the per-column behaviour
   *  unambiguous for the admin UI. */
  // (kept as an inline literal type in the method signature below)

  /** Counter-gap reconciliation. Compares the pump's current lifetime counter
   *  to `column.lastLifetimeCounterL`, then subtracts the litres ALREADY
   *  recorded as sales since that baseline was stamped. Any remainder is fuel
   *  the pump dispensed without a matching sale — i.e. it ran while the ERP was
   *  offline (power cut, network down, crash) or the pult was used during a
   *  transient COM disconnect. The remainder is recovered as a single Sale
   *  attached to the current open shift so totals stay honest, then the
   *  baseline is advanced to the current counter.
   *
   *  `opts.reason` tags the recovered sale. Every caller books 'lost' (owner
   *  decision 2026-11-05): a gap row must never look like a pult sale, or the
   *  read-time 902 chain (sales/sales902.ts) could take it for a real fill and
   *  derive a wrong figure. Until then the shift-handover and admin sweeps
   *  booked 'trk'; those older rows are told apart by id (sales902 marker).
   *
   *  Triggered on Sbros (per-column) and by the admin reconcile endpoint. */
  async reconcileWireGap(
    columnId: string,
    opts: { reason?: 'trk' | 'lost'; current?: number; lostAt?: Date } = {},
  ): Promise<{
    columnId: string;
    columnNumber: number;
    outcome:
      | 'no_driver'
      | 'read_failed'
      | 'first_baseline'
      | 'no_change'
      | 'sanity_capped'
      | 'no_open_shift'
      | 'recovered';
    baseline?: number;
    current?: number;
    delta?: number;
    recorded?: number;
    gap?: number;
    saleId?: string | number;
    note?: string;
  }> {
    const reason = opts.reason ?? 'lost';
    const col = await this.repo.findOne({ where: { id: columnId } });
    const colNum = col?.number ?? 0;
    if (!col) {
      return { columnId, columnNumber: 0, outcome: 'no_driver', note: 'column not found' };
    }
    const a = this.drivers.get(this.dkey(columnId));
    if (!a) {
      return { columnId, columnNumber: colNum, outcome: 'no_driver', note: 'not connected' };
    }
    // Current lifetime counter — caller may pass it (read once at Sbros and
    // reused here, avoiding a second counter read / tablo flicker); otherwise
    // read it now. Must be known for a meaningful delta.
    let current: number | null = opts.current ?? null;
    if (current == null) {
      // Trust-filtered read (multi-sample + plausibility): a firmware garbage
      // read returns null → 'read_failed' below, and we leave the baseline where
      // it is (never advance it to a phantom value).
      current = await this.readTrustedCounter(columnId, a.driver);
    }
    if (current == null) {
      return { columnId, columnNumber: colNum, outcome: 'read_failed', note: 'counter unavailable or distrusted' };
    }
    const stampBaseline = () =>
      this.runWrite(columnId, () =>
        this.repo.update({ id: columnId }, { lastLifetimeCounterL: current!, lastLifetimeCounterAt: new Date() }),
      );
    // Anchor the gap on the LAST recorded sale's 902 (self-healing; avoids the
    // timestamp-boundary double-subtraction that under-reported the gap). null →
    // no prior sale AND no baseline → first-ever reading, just stamp it.
    const ag = await this.anchoredGap(columnId, current, 0);
    if (ag == null) {
      await stampBaseline();
      this.log.log(`reconcileWireGap column ${colNum}: baseline=${current} L (first reading)`);
      return { columnId, columnNumber: colNum, outcome: 'first_baseline', current };
    }
    const previous = ag.anchor;
    const delta = +(current - previous).toFixed(3);
    const gap = ag.gap;
    // `recorded` = litres recorded strictly after the anchor sale (delta − gap),
    // kept for the diagnostic return below.
    const recorded = +(delta - gap).toFixed(3);
    // Epsilon swallows centilitre-counter vs litre-sale rounding (the counter
    // is 0.01 L resolution; a recorded fill matches it to within a cl).
    const GAP_EPSILON_L = 0.1;
    if (gap <= GAP_EPSILON_L) {
      // Everything the counter advanced is accounted for by recorded sales
      // (or the counter didn't move). Nothing to recover. A meaningfully
      // NEGATIVE gap is still logged — recorded litres exceeding the counter
      // advance means the anchor math is off (or the counter moved backwards),
      // and silently swallowing that hid the same-second window bug.
      if (gap < -GAP_EPSILON_L) {
        this.log.warn(
          `reconcileWireGap column ${colNum}: negative gap ${gap} L ` +
            `(baseline=${previous}, current=${current}, recorded=${recorded}) — anchors need checking`,
        );
      }
      await stampBaseline();
      return {
        columnId,
        columnNumber: colNum,
        outcome: 'no_change',
        baseline: previous,
        current,
        delta,
        recorded,
        gap,
      };
    }
    // Silent auto-book cap — the SAME class constant as recordLostSale (final
    // design 2026-07-19): ≤ 1000 L books right here (routine POS-blip
    // recovery); a bigger gap is NOT booked unattended — it stays in the
    // shift-close "Farq" (computed from the shift-open snapshot, so stamping
    // the baseline here does NOT erase it) and books in full at the close
    // action, where the operator sees the number. Error-level so the Telegram
    // relay announces the deferral immediately.
    if (gap > ColumnsBusService.GAP_SANITY_CAP_L) {
      this.log.error(
        `reconcileWireGap column ${colNum}: gap ${gap} L exceeds the ${ColumnsBusService.GAP_SANITY_CAP_L} L ` +
          `silent auto-book cap (baseline=${previous}, current=${current}, recorded=${recorded}) — deferred ` +
          `to the SHIFT CLOSE "Farq". Verify the pump against the till meanwhile.`,
      );
      // Baseline deliberately NOT stamped: within the shift the close farq
      // (open-snapshot based) books this anyway, but if the gap ever straddles
      // a shift boundary (close snapshot unreadable → next shift's open
      // snapshot swallows the fuel), the un-stamped baseline is the ONLY
      // surviving evidence — each reconnect re-detects it and re-alerts until
      // it books or the admin resolves via previewCounters/saveBaselines.
      // Once the close books the residual, the booked sale lands in
      // `recorded` and the recomputed gap collapses to ~0 → stamps then.
      return {
        columnId,
        columnNumber: colNum,
        outcome: 'sanity_capped',
        baseline: previous,
        current,
        delta,
        recorded,
        gap,
        note: `> ${ColumnsBusService.GAP_SANITY_CAP_L} L cap`,
      };
    }
    const shift = await this.shifts.getCurrentOpenShift().catch(() => null);
    if (!shift) {
      // No open shift — can't attach the recovered fill to anything yet. Do NOT
      // advance the baseline: leaving it preserves this gap as PENDING, so the
      // first Sbros after a shift is opened recovers the fuel dispensed while
      // closed as a 'lost' sale for that shift (instead of losing it forever).
      this.log.warn(
        `reconcileWireGap column ${colNum}: +${gap} L gap but no open shift — kept pending (baseline NOT advanced)`,
      );
      return {
        columnId,
        columnNumber: colNum,
        outcome: 'no_open_shift',
        baseline: previous,
        current,
        delta,
        recorded,
        gap,
      };
    }
    const ppl = await this.priceFor(columnId);
    let saleId: string | number | undefined;
    try {
      const sale = await this.sales.recordCompletedFill({
        columnId,
        columnNumber: colNum,
        shiftId: shift.id,
        // Attribute the recovered fill to the on-duty operator (who opened the
        // shift), on the station's default tender; the row stays editable after close for
        // reclassification (see recordLostSale for the full rationale).
        operatorId: shift.operatorId,
        operatorName: shift.operatorName,
        clientId: null,
        vehiclePlate: null,
        paymentMethod: await this.defaultTender(),
        liters: gap,
        amount: Math.round(gap * ppl),
        pricePerLiter: ppl,
        // Always 'lost' now (see the method doc) — a gap row, never a pult sale.
        reason,
        // The 902 reading at this Sbros — the lifetime total after the gap.
        lifetimeCounterL: current,
      });
      saleId = (sale as any)?.id;
      // The trace a shift-boundary question needs: which shift/operator took the
      // litres, from which anchor sale, and since when the column was unreachable.
      this.log.log(
        `reconcileWireGap column ${colNum}: +${gap} L recovered as '${reason}' sale (delta=${delta}, recorded=${recorded})` +
          ` → shift #${shift.id} (op ${shift.operatorName}); anchor sale #${ag.anchorSaleId ?? '—'} ${ColumnsBusService.stamp(ag.anchorAt)}` +
          (opts.lostAt ? `; column lost since ${ColumnsBusService.stamp(opts.lostAt)}` : ''),
      );
    } catch (e: any) {
      this.log.error(`reconcileWireGap sale write failed column ${colNum}: ${e.message}`);
    }
    await stampBaseline();
    return {
      columnId,
      columnNumber: colNum,
      outcome: 'recovered',
      baseline: previous,
      current,
      delta,
      recorded,
      gap,
      saleId,
    };
  }

  /** Run `reconcileWireGap` for every connected column in parallel — used by
   *  the admin-triggered POST /columns/reconcile-counters endpoint. When
   *  `fillialId` is given (e.g. shift handover), only that branch's columns are
   *  reconciled, so a multi-fillial cloud backend doesn't attribute one
   *  branch's gap to another's shift. */
  async reconcileWireGapAll(fillialId?: string | null) {
    let ids = this.tenantDrivers().map(([, a]) => a.columnId);
    if (fillialId != null && ids.length) {
      const cols = await this.repo.find({ where: { id: In(ids) } });
      const allow = new Set(cols.filter((c) => c.fillialId === fillialId).map((c) => c.id));
      ids = ids.filter((id) => allow.has(id));
    }
    return Promise.all(ids.map((id) => this.reconcileWireGap(id)));
  }

  /** Persist a list of (columnId, baseline) pairs as the new
   *  `lastLifetimeCounterL` values. Used by the admin "Save current as
   *  baseline" button in the Counter-Preview modal: after the admin has
   *  inspected the wire-vs-DB diff and decided the wire is now the truth
   *  (e.g. after a verified brain-swap or just to reset the audit window),
   *  this records the new ground truth so future previews/reconciles start
   *  from the right floor. */
  async saveBaselines(items: { columnId: string; value: number }[]) {
    const out: { columnId: string; ok: boolean; savedAt?: Date; error?: string }[] = [];
    const now = new Date();
    for (const it of items) {
      try {
        if (!Number.isFinite(it.value) || it.value < 0) {
          out.push({ columnId: it.columnId, ok: false, error: 'invalid value' });
          continue;
        }
        await this.repo.update({ id: it.columnId }, { lastLifetimeCounterL: it.value, lastLifetimeCounterAt: now });
        out.push({ columnId: it.columnId, ok: true, savedAt: now });
      } catch (e: any) {
        out.push({ columnId: it.columnId, ok: false, error: e.message });
      }
    }
    return out;
  }

  /** READ-ONLY counter preview — fully diagnostic, never writes anything.
   *  Reads each active column's lifetime counter, compares to the persisted
   *  baseline (`fuel_columns.lastLifetimeCounterL`), and returns per-column
   *  delta + a status hint. Used by the Columns page's "↻ Counter farqini
   *  tekshirish" button so the admin can inspect the wire-vs-DB state without
   *  creating Sales or touching baselines. */
  async previewCounters(): Promise<
    {
      columnId: string;
      columnNumber: number;
      comPort: string;
      baseline: number | null;
      current: number | null;
      delta: number | null;
      status: 'ok' | 'gap' | 'sanity_capped' | 'counter_reset' | 'no_baseline' | 'no_driver' | 'read_failed';
      note?: string;
    }[]
  > {
    // Same auto-book cap as the live reconcile paths — the diagnostic must
    // label a delta 'sanity_capped' with the SAME boundary the booking uses.
    const SANITY_CAP_L = ColumnsBusService.GAP_SANITY_CAP_L;
    const RESET_THRESHOLD_L = 0.5; // anything more than half a litre BACKWARDS
    const columns = await this.repo.find({ where: { active: true } });
    const out: Array<{
      columnId: string;
      columnNumber: number;
      comPort: string;
      baseline: number | null;
      current: number | null;
      delta: number | null;
      status: 'ok' | 'gap' | 'sanity_capped' | 'counter_reset' | 'no_baseline' | 'no_driver' | 'read_failed';
      note?: string;
    }> = [];

    for (const c of columns) {
      const baseline = c.lastLifetimeCounterL != null ? Number(c.lastLifetimeCounterL) : null;
      const base = {
        columnId: c.id,
        columnNumber: c.number,
        comPort: c.comPort ?? '',
        baseline,
      };
      const a = this.drivers.get(this.dkey(c.id));
      if (!a) {
        out.push({ ...base, current: null, delta: null, status: 'no_driver', note: 'not connected' });
        continue;
      }
      try {
        const r = await a.driver.readCounters();
        const current = r.shiftLiters ?? r.lifetimeLiters;
        if (current == null) {
          out.push({ ...base, current: null, delta: null, status: 'read_failed', note: 'no counter reply' });
          continue;
        }
        if (baseline == null) {
          out.push({ ...base, current, delta: null, status: 'no_baseline' });
          continue;
        }
        const delta = +(current - baseline).toFixed(3);
        let status: 'ok' | 'gap' | 'sanity_capped' | 'counter_reset' = 'ok';
        let note: string | undefined;
        if (delta < -RESET_THRESHOLD_L) {
          // Counter went BACKWARDS. UZSG-1 controllers have NO user-accessible
          // counter reset (confirmed live), so this is almost always one of:
          //   - controller board was physically swapped (fraud)
          //   - power surge / EEPROM corruption wiped the counter (rare)
          //   - firmware register overflow + wraparound (very rare)
          // Pure wire-data can't distinguish them — flag it loudly and let
          // the admin verify the tamper-evident seal on the controller box.
          status = 'counter_reset';
          note = `Counter ortga ketdi (${delta} L) — plata almashtirilgan bo'lishi mumkin`;
        } else if (delta > SANITY_CAP_L) {
          status = 'sanity_capped';
          note = `> ${SANITY_CAP_L} L — likely firmware noise`;
        } else if (delta > 0.001) {
          status = 'gap';
        }
        out.push({ ...base, current, delta, status, note });
      } catch (e: any) {
        out.push({
          ...base,
          current: null,
          delta: null,
          status: 'read_failed',
          note: e.message,
        });
      }
    }
    out.sort((a, b) => a.columnNumber - b.columnNumber);
    return out;
  }

  /** Snapshot all active columns' lifetime counters into a `{colId: liters}`
   *  map — used by ShiftsService.open/close to record per-shift baselines for
   *  the virtual shift counter on the dashboard. Reads run in PARALLEL and
   *  each has a hard 2-second cap so an unresponsive column (clogged txChain
   *  from repeated poll timeouts) can't stall the whole snapshot. */
  async snapshotLifetimeCounters(): Promise<Record<string, number>> {
    const out: Record<string, number> = {};
    const readWithTimeout = (columnId: string, a: Active): Promise<void> => {
      // Mid-fill the 902 register is not a clean-idle lifetime value — never
      // sample it (a shift opened while a pult fill runs was exactly how
      // column 2 lost its open baseline on 2026-07-06). The column lands in
      // the caller's "missing" set and the open-path backfill picks it up
      // after the fill completes.
      if ((a.driver as any).state === 'filling') {
        // log, not warn: the shift modal's preview polls this while a fill runs; the
        // open path raises its own warning for a busy column and the close is blocked.
        this.log.log(`snapshotLifetimeCounters column ${a.columnNumber}: filling — skipped (busy)`);
        return Promise.resolve();
      }
      // The timer is cleared once the read settles: left running it logged
      // "2s timeout, skipping" two seconds after EVERY snapshot, good reads included.
      let timer: NodeJS.Timeout | undefined;
      return Promise.race([
        a.driver.readCounters().then((r) => {
          const value = r.shiftLiters ?? r.lifetimeLiters;
          // ONLY returns the value (for the per-shift virtual counter baseline).
          // Do NOT write lastLifetimeCounterL here — that 902 baseline is owned
          // by the completed-handler reconcile (advanced at each Sbros AFTER the
          // lost + transaction are recorded).
          // ≤0 is the firmware's Sbros-settle artifact (see readTrustedCounter) —
          // a 0 baseline here would wreck the whole shift's wire reconcile, so
          // treat it exactly like a failed read.
          if (value != null && Number(value) > 0) out[columnId] = Number(value);
          else if (value != null) this.log.warn(`snapshotLifetimeCounters column ${columnId}: non-positive read ${value} — skipped`);
        }),
        new Promise<void>((resolve) => {
          timer = setTimeout(() => {
            this.log.warn(`snapshotLifetimeCounters column ${columnId}: 2s timeout, skipping`);
            resolve();
          }, 2000);
        }),
      ])
        .catch((e: any) => {
          this.log.warn(`snapshotLifetimeCounters column ${columnId}: ${e.message}`);
        })
        .finally(() => clearTimeout(timer));
    };
    await Promise.all(this.tenantDrivers().map(([, a]) => readWithTimeout(a.columnId, a)));
    return out;
  }

  /** Litres the counter shows past the last booked position, which the next Sbros (or
   *  the close) will book as 'lost' into the shift open THEN. That shift must start
   *  before them: started on the live counter it has them in its sales but not in its
   *  902 Δ — a station showed 57.30 L more sold than dispensed (2027-01-01, litres
   *  pumped while the ERP was off). Above the silent cap nothing is booked mid-shift,
   *  and an absurd gap is a wrong anchor — the live counter stands. */
  private async unbookedGap(columnId: string, current902: number): Promise<number> {
    const gap = (await this.anchoredGap(columnId, current902).catch(() => null))?.gap ?? 0;
    if (gap <= ColumnsBusService.GAP_EPSILON_L || gap > ColumnsBusService.GAP_SANITY_CAP_L) return 0;
    this.log.warn(`shift open: column ${columnId} has ${gap} L not booked yet (902 ${current902}) — the shift starts before them`);
    return gap;
  }

  /** Shift-OPEN counter snapshot. Every active column SHOULD deliver a positive
   *  902 — a hole in `pultCountersAtOpen` disables the shift wire-reconcile for
   *  that column for the WHOLE shift (2026-07-06: column 2's missing open key is
   *  why its 21 L never got recovered at close). Retries a few times (the pump
   *  may still be in its post-Sbros settle window). Does NOT block the open:
   *  columns that still fail are returned in `missing` — the caller alerts the
   *  operator and schedules backfillOpenCounters() to keep retrying quietly. */
  async snapshotLifetimeCountersForOpen(): Promise<{
    counters: Record<string, number>;
    missing: Array<{ columnId: string; columnNumber: number; busy: boolean }>;
    /** columnId → № for the caller's log line. */
    numbers: Record<string, number>;
  }> {
    // No serial layer in this process (cloud viewer / pre-setup station) —
    // nothing to snapshot or enforce; keep the legacy best-effort behaviour.
    if (this.tenantDrivers().length === 0) return { counters: {}, missing: [], numbers: {} };
    const activeCols = await this.repo.find({ where: { active: true } });
    const numbers = Object.fromEntries(activeCols.map((c) => [c.id, c.number]));
    const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
    let out: Record<string, number> = {};
    for (let attempt = 0; attempt < 3; attempt++) {
      if (attempt > 0) await sleep(700);
      const read = await this.snapshotLifetimeCounters();
      out = { ...read, ...out }; // keep earlier good values, add new ones
      if (activeCols.every((c) => out[c.id] != null)) break;
    }
    for (const id of Object.keys(out)) out[id] = +(out[id] - (await this.unbookedGap(id, out[id]))).toFixed(3);
    const missing = activeCols
      .filter((c) => out[c.id] == null)
      .map((c) => ({
        columnId: c.id,
        columnNumber: c.number,
        // A column mid-fill at shift open is BENIGN: the 902 is unreadable
        // while dispensing (2026-07-06 column 2 case) — the backfill takes the
        // baseline after the fill completes. Only a non-busy silent column is
        // worth alarming the owner about.
        busy: (this.drivers.get(this.dkey(c.id))?.driver as any)?.state === 'filling',
      }))
      .sort((a, b) => a.columnNumber - b.columnNumber);
    const busyNums = missing.filter((m) => m.busy).map((m) => `№${m.columnNumber}`).join(', ');
    const deadNums = missing.filter((m) => !m.busy).map((m) => `№${m.columnNumber}`).join(', ');
    if (busyNums) {
      this.log.warn(
        `shift open: column(s) ${busyNums} busy filling — 902 baseline deferred to background backfill`,
      );
    }
    if (deadNums) {
      // warn, not error: the background backfill usually fills the hole within
      // minutes; only its final failure (backfillOpenCounters) alerts Telegram.
      this.log.warn(
        `shift open: column(s) ${deadNums} did not answer the 902 counter read after 3 attempts — ` +
          `opening anyway, background backfill scheduled`,
      );
    }
    return { counters: out, missing, numbers };
  }

  /** Detached background retry for open-baseline holes: keeps re-reading the
   *  missing columns' 902 and merges every value it obtains into the OPEN
   *  shift's `pultCountersAtOpen` (absent keys only — never overwrites). Runs
   *  for a bounded number of attempts, stops early once nothing is missing or
   *  the shift is no longer open. Tenant/fillial context is captured NOW
   *  (synchronously, inside the caller's request) and re-established around
   *  each attempt. */
  backfillOpenCounters(
    shiftId: string,
    missing: Array<{ columnId: string; columnNumber: number; busy?: boolean }>,
  ): void {
    if (missing.length === 0) return;
    const tenantDb = this.actingDb();
    const fillialId = effectiveFillialId();
    let remaining = [...missing];
    const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
    // A column can be missing because it was mid-fill at open (benign — the
    // 2026-07-06 column 2 case): a fill takes minutes, so the retry window
    // must comfortably outlast one (≈16 min total).
    const delaysMs = [15_000, 30_000, 60_000, 120_000, 180_000, 240_000, 300_000];
    void (async () => {
      for (let attempt = 0; attempt < delaysMs.length && remaining.length > 0; attempt++) {
        await sleep(delaysMs[attempt]);
        try {
          await runWithTenant(tenantDb, () =>
            runWithFillial(fillialId ?? null, false, async () => {
              const read = await this.snapshotLifetimeCounters();
              // Fuel dispensed on the column SINCE the shift opened is already
              // recorded as its sales (completed fill → trk/pos row, offline
              // gap → lost row). Subtracting them re-bases the late reading
              // back to the OPEN moment, so the close reconcile keeps its full
              // sensitivity — without this, a fill that completed before the
              // backfill read would be invisible to the shift reconcile. Litres
              // not booked yet go into this shift too (see unbookedGap).
              const recorded = await this.sales
                .litersByColumnForShift(shiftId)
                .catch(() => ({}) as Record<string, number>);
              const add: Record<string, number> = {};
              for (const m of remaining) {
                const cur = read[m.columnId];
                if (cur == null) continue;
                const rec = Number((recorded as Record<string, number>)[m.columnId] ?? 0);
                const base = +(cur - rec - (await this.unbookedGap(m.columnId, cur))).toFixed(3);
                if (base > 0) add[m.columnId] = base;
                else {
                  this.log.warn(
                    `backfillOpenCounters column №${m.columnNumber}: reconstructed baseline ${base} ≤ 0 ` +
                      `(read=${cur}, recorded=${rec}) — skipped`,
                  );
                }
              }
              if (Object.keys(add).length === 0) return;
              const merged = await this.shifts.mergeOpenCounters(shiftId, add);
              if (merged == null) {
                // shift closed / gone — stop retrying
                remaining = [];
                return;
              }
              remaining = remaining.filter((m) => !(m.columnId in add));
              this.log.log(
                `backfillOpenCounters shift ${shiftId}: filled column(s) ` +
                  Object.keys(add)
                    .map((id) => `№${missing.find((m) => m.columnId === id)?.columnNumber ?? id}`)
                    .join(', ') +
                  (remaining.length ? ` — still missing ${remaining.length}` : ' — complete'),
              );
            }),
          );
        } catch (e: any) {
          this.log.warn(`backfillOpenCounters shift ${shiftId} attempt ${attempt + 1}: ${e.message}`);
        }
      }
      if (remaining.length > 0) {
        const nums = remaining.map((m) => `№${m.columnNumber}`).join(', ');
        this.log.error(
          `backfillOpenCounters shift ${shiftId}: column(s) ${nums} never answered the 902 read — ` +
            `their shift wire-reconcile will rely on the close-time anchor fallback`,
        );
      }
    })();
  }

  /** Shift-CLOSE counter snapshot — best-effort + anchor fallback. Closing must
   *  never be blocked by a pump hiccup, but a missing key would leave the shift
   *  row incomplete and skip that column's close reconcile. For a column whose
   *  live read failed, fall back to its last known accounted position
   *  (max of last sale's 902 + the sales booked after it, the reconcile baseline
   *  and the shift's own open value) — that value is ≤ the true counter, so the
   *  reconcile can only UNDER-claim (never mints phantom lost fuel), and the
   *  open→close chain stays continuous for the next shift.
   *  Walks the active ROWS, not the live drivers: a silent pump has no driver at all
   *  (see `lost`), and a shift closed with its dispensers switched off was left
   *  without their close values (2027-01-01). */
  async snapshotLifetimeCountersForClose(
    openCounters?: Record<string, number> | null,
  ): Promise<{ counters: Record<string, number>; fallback: number[] }> {
    const out = await this.snapshotLifetimeCounters();
    const fallback: number[] = []; // column №s whose value is the anchor, not a live read
    const cols = await this.repo.find({ where: { active: true }, order: { number: 'ASC' } });
    for (const col of cols) {
      if (out[col.id] != null) continue;
      const last = await this.sales.lastSale902(col.id, col.counterFromSaleId).catch(() => null);
      const after = last ? await this.sales.litersAfterSaleForColumn(col.id, last.id).catch(() => 0) : 0;
      const fb = +Math.max(
        last ? last.l902 + after : 0,
        Number(col.lastLifetimeCounterL ?? 0),
        Number(openCounters?.[col.id] ?? 0),
      ).toFixed(3);
      if (fb > 0) {
        out[col.id] = fb;
        fallback.push(col.number);
        this.log.warn(
          `snapshotLifetimeCountersForClose column ${col.number}: live 902 read failed — ` +
            `snapshot filled from last accounted position ${fb} L`,
        );
      }
    }
    return { counters: out, fallback };
  }

  /** True if any active column is currently filling – used by shift-close precheck. */
  anyFilling(): { any: boolean; ids: string[]; numbers: number[] } {
    const ids: string[] = [];
    const numbers: number[] = [];
    for (const [, a] of this.tenantDrivers()) {
      if (a.driver.liveState === 'filling') {
        ids.push(a.columnId);
        numbers.push(a.columnNumber);
      }
    }
    return { any: ids.length > 0, ids, numbers };
  }

  /** Columns of the acting tenant that have a finished/paused fill still on the
   *  tablo, not yet Sbros'd. Used by the close-shift precheck: closing a shift in
   *  this state would auto-Sbros and book the retained fuel as a 'lost' sale, so
   *  the operator must clear each column first. */
  anyPendingSbros(): { any: boolean; ids: string[]; numbers: number[] } {
    const ids: string[] = [];
    const numbers: number[] = [];
    for (const [, a] of this.tenantDrivers()) {
      if (a.driver.hasFillOnTablo) {
        ids.push(a.columnId);
        numbers.push(a.columnNumber);
      }
    }
    return { any: ids.length > 0, ids, numbers };
  }

  /** Columns of the acting tenant whose fill is NOT finished — either actively
   *  filling OR stopped/paused on the tablo (not yet Sbros'd). Used to block a
   *  price change: changing the price while a fill is unfinished would re-value
   *  the already-dispensed fuel still on the tablo (the fill's locked price). */
  anyUnfinishedFill(): { any: boolean; ids: string[]; numbers: number[] } {
    const ids: string[] = [];
    const numbers: number[] = [];
    for (const [, a] of this.tenantDrivers()) {
      if (a.driver.liveState === 'filling' || a.driver.hasFillOnTablo) {
        ids.push(a.columnId);
        numbers.push(a.columnNumber);
      }
    }
    return { any: ids.length > 0, ids, numbers };
  }
}
