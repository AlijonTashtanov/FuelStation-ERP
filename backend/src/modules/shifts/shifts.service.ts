import { BadRequestException, forwardRef, Inject, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { IsNull } from 'typeorm';
import { Shift, ShiftComment, ShiftPriceSnapshot, ShiftTankSnapshot } from './shift.entity';
import { FuelColumn } from '../columns/column.entity';
import { TankEvent } from '../tank/tank-event.entity';
import { ClientRefuel } from '../refuels/refuel.entity';
import { FuelService } from '../fuel/fuel.service';
import { TenantDb } from '../../common/tenant/tenant-db';
import { fillialWhere, scopeFillial } from '../fillials/fillial-context';
import { SettingsService } from '../settings/settings.service';
import { ColumnsBusService } from '../columns/serial/columns-bus.service';
import { RealtimeGateway } from '../realtime/realtime.gateway';
import { UsersService } from '../users/users.service';
import { StationPolicyService, clampToFloor } from '../station-policy/station-policy.service';

@Injectable()
export class ShiftsService {
  /** One line per shift event (opened / closed / handover) so a shift-boundary
   *  question can be traced from the file log alone (komakay 2026-11-16). */
  private readonly log = new Logger(ShiftsService.name);

  constructor(
    private readonly tdb: TenantDb,
    @Inject(forwardRef(() => SettingsService))
    private readonly settings: SettingsService,
    @Inject(forwardRef(() => ColumnsBusService))
    private readonly bus: ColumnsBusService,
    private readonly realtime: RealtimeGateway,
    private readonly users: UsersService,
    private readonly policy: StationPolicyService,
    @Inject(forwardRef(() => FuelService))
    private readonly fuel: FuelService,
  ) {}

  private get repo() {
    return this.tdb.repoSync(Shift);
  }
  private get cmt() {
    return this.tdb.repoSync(ShiftComment);
  }

  /** Shift ids whose close is mid-flight. Single monoblock = single process, so
   *  an in-memory set is a sufficient mutex to serialize concurrent close calls
   *  (which otherwise race the multi-second hardware/reconcile sequence). */
  private readonly closing = new Set<string>();

  async list(opts: {
    status?: string;
    from?: Date;
    to?: Date;
    page?: number;
    limit?: number;
  }) {
    const page = Math.max(1, opts.page ?? 1);
    const limit = Math.min(Math.max(1, opts.limit ?? 50), 500);
    const qb = this.repo.createQueryBuilder('s').where('s.deletedAt IS NULL');
    scopeFillial(qb, 's');
    if (opts.status) qb.andWhere('s.status = :st', { st: opts.status });
    // Owner history window: never list past the station policy floor — the
    // floor is a predicate of its own so a date-less request is floored too.
    // It never cuts the shift in progress (StationPolicyService caps it at the
    // open shift's start). No-op without a policy / on the cloud.
    const floor = await this.policy.historyFloor();
    const from = clampToFloor(opts.from, floor);
    if (from) qb.andWhere('s.openedAt >= :f', { f: from });
    else if (floor) qb.andWhere('s.openedAt >= :floor', { floor });
    if (opts.to) qb.andWhere('s.openedAt <= :t', { t: opts.to });
    qb.orderBy('s.openedAt', 'DESC')
      .skip((page - 1) * limit)
      .take(limit);
    const [items, total] = await qb.getManyAndCount();
    return { items, total, page, limit };
  }

  get(id: string) {
    return this.repo.findOne({ where: { ...fillialWhere(), id } });
  }

  /** Operator-role users in the active branch — for the handover picker. */
  listOperators() {
    return this.users.listOperators();
  }

  /** Shift-level reconciliation preview for the close modal: per-column 902
   *  advance (current − open) vs Sales recorded, and the total diff that will be
   *  auto-inserted on close. Read-only. */
  reconcilePreview(shiftId: string) {
    return this.bus.reconcileShiftDiff(shiftId);
  }

  async getCurrentOpenShiftId(): Promise<string | null> {
    const s = await this.repo.findOne({ where: { ...fillialWhere(), status: 'open', deletedAt: IsNull() }, order: { openedAt: 'DESC' } });
    return s?.id ?? null;
  }

  /** Current open shift with its on-duty operator. After a handover this is the
   *  operator who took over (`currentOperator*`), otherwise the one who opened
   *  it. Used to attribute pult / lost (offline) fills to the on-duty operator. */
  async getCurrentOpenShift(): Promise<{ id: string; operatorId: string; operatorName: string } | null> {
    const s = await this.repo.findOne({ where: { ...fillialWhere(), status: 'open', deletedAt: IsNull() }, order: { openedAt: 'DESC' } });
    if (!s) return null;
    return {
      id: s.id,
      operatorId: s.currentOperatorId ?? s.openedById,
      operatorName: s.currentOperatorName ?? s.openedByName,
    };
  }

  /** Hand the open shift over to another operator WITHOUT closing it. The shift
   *  keeps its original opener for history; only the on-duty operator changes,
   *  so subsequent fills/actions attribute to the new operator. Logged as a
   *  shift comment for the audit trail.
   *
   *  Before switching, any wire-counter gap is reconciled into 'lost' sales
   *  attributed to the OUTGOING operator (and the per-column baseline advances),
   *  so unaccounted fuel stays with the shift that produced it and does NOT
   *  carry over to the incoming operator. Returns the new operator name and the
   *  litres recovered as lost during this handover. */
  async handover(shiftId: string, newUserId: string): Promise<{ operatorName: string; lostLiters: number }> {
    const s = await this.get(shiftId);
    if (!s) throw new NotFoundException();
    if (s.status !== 'open') throw new BadRequestException('Shift not open');
    const u = await this.users.findById(newUserId);
    if (!u) throw new BadRequestException('User not found');

    const withTimeout = <T>(p: Promise<T>, ms: number, fb: T): Promise<T> =>
      Promise.race([p.catch(() => fb), new Promise<T>((r) => setTimeout(() => r(fb), ms))]);

    // Zero the pult board's 901 (smena) display for the incoming operator — the
    // SAME Sbros shift-close sends, which clears the board's current-dose
    // register while preserving 902. Done BEFORE the
    // reconcile (mirrors close()): a tracked fill still on a tablo is finalised
    // as a Sale by the Sbros 'completed' handler, then the 1 s settle lets that
    // Sale land so the reconcile below doesn't double-count it. Best-effort +
    // capped so an unresponsive pump can't freeze the handover.
    await withTimeout(this.bus.closeShiftAll(), 6000, []);
    await new Promise((r) => setTimeout(r, 1000));

    // Reconcile residual wire gaps — attributed to the current (still outgoing)
    // operator. Scope to this shift's branch. Best-effort: a hardware hiccup
    // must not block the handover.
    let lostLiters = 0;
    try {
      const rec = await withTimeout(this.bus.reconcileWireGapAll(s.fillialId ?? null), 5000, []);
      lostLiters = +rec
        .filter((r) => r.outcome === 'recovered')
        .reduce((sum, r) => sum + (r.gap ?? 0), 0)
        .toFixed(3);
    } catch {
      /* ignore — handover proceeds even if reconcile failed */
    }

    const outgoing = s.currentOperatorName ?? s.openedByName;
    s.currentOperatorId = newUserId;
    s.currentOperatorName = u.fullName;
    await this.repo.save(s);
    this.log.log(`shift #${s.id} handover ${outgoing} → ${u.fullName} — lost +${lostLiters} L`);

    this.realtime.emitShift('opened', s);
    return { operatorName: u.fullName, lostLiters };
  }

  async open(userId: string) {
    const existing = await this.repo.findOne({ where: { ...fillialWhere(), status: 'open' } });
    if (existing) throw new BadRequestException('Another shift is already open');
    const u = await this.users.findById(userId);
    if (!u) throw new BadRequestException('User not found');
    const set = await this.settings.get();
    // Snapshot every active column's lifetime counter — the baseline for the
    // per-shift virtual pult counter AND the shift wire-reconcile. A missing
    // baseline key silently disables that column's reconcile for the whole
    // shift (2026-07-06: column 2's missing open key is why its 21 L was never
    // recovered at close). The snapshot retries a few times but NEVER blocks
    // the open: columns that still fail are surfaced to the operator as a
    // warning (`counterWarnings` on the response) and a detached background
    // backfill keeps retrying + merging into pultCountersAtOpen.
    const snap = await this.bus.snapshotLifetimeCountersForOpen();
    const fuelSnap = await this.snapshotFuel();
    const s = this.repo.create({
      openedById: userId,
      openedByName: u.fullName,
      openedAt: new Date(),
      tankLitersAtOpen: set.tankLiters,
      pricePerLiterAtOpen: set.pricePerLiter,
      tanksAtOpen: fuelSnap.tanks,
      pricesAtOpen: fuelSnap.prices,
      status: 'open',
      pultCountersAtOpen: snap.counters,
    });
    const saved = await this.repo.save(s);
    this.log.log(
      `shift #${saved.id} opened by ${u.fullName} — 902: ` +
        (Object.entries(snap.counters)
          .map(([id, v]) => `№${snap.numbers[id] ?? id} ${v}`)
          .join(', ') || '—') +
        `; missing: ${snap.missing.map((m) => `№${m.columnNumber}`).join(', ') || '—'}`,
    );
    if (snap.missing.length > 0) {
      this.bus.backfillOpenCounters(saved.id, snap.missing);
    }
    this.realtime.emitShift('opened', saved);
    // Non-persistent warning for the operator's toast: columns whose 902 didn't
    // answer at open (background backfill is running for them).
    return Object.assign(saved, {
      counterWarnings: snap.missing.map((m) => m.columnNumber),
    });
  }

  /** Benzin ERP: every tank's level and every product's retail price, as stamped
   *  on a shift boundary. Never throws — a shift must always open / close. An
   *  empty list comes back as null, so a station with no tanks / fuel types
   *  keeps only the legacy scalars. A switched-off tank is still listed while it
   *  holds fuel (its litres are stock the shift hands over). */
  private async snapshotFuel(): Promise<{ tanks: ShiftTankSnapshot[] | null; prices: ShiftPriceSnapshot[] | null }> {
    try {
      const [tanks, types] = await Promise.all([this.fuel.listTanks(), this.fuel.listTypes()]);
      const t: ShiftTankSnapshot[] = tanks
        .filter((x) => x.active || Math.abs(x.liters) > 0.0005)
        .map((x) => ({
          tankSyncId: x.syncId ?? '',
          number: x.number,
          name: x.name,
          fuelCode: x.fuelCode,
          fuelName: x.fuelName,
          liters: +x.liters.toFixed(3),
        }));
      const p: ShiftPriceSnapshot[] = types
        .filter((x) => x.active)
        .map((x) => ({
          fuelTypeSyncId: x.syncId ?? '',
          fuelCode: x.code,
          fuelName: x.name,
          pricePerLiter: Number(x.pricePerLiter) || 0,
        }));
      return { tanks: t.length ? t : null, prices: p.length ? p : null };
    } catch (e) {
      this.log.warn(`fuel snapshot failed: ${(e as Error).message}`);
      return { tanks: null, prices: null };
    }
  }

  /**
   * Tank cross-check at close (independent witness), per tank: the ledger drop
   * over the shift should equal what the tank's nozzles dispensed (Σ 902 deltas)
   * minus what was booked INTO it meanwhile (deliveries, stock-takes, stornos;
   * a manual corporate refuel counts as litres booked OUT without a pump):
   *
   *   mismatch = (open − close) − dispensed + movements
   *
   * A meaningful mismatch means litres left (or entered) the ledger without a
   * pump counter or a tank event behind them. Informational — it returns the
   * comment bodies to log on the shift, never blocks the close. The legacy
   * Settings tank is one more row (nozzles with no tank), checked only when it
   * was ever configured (a non-zero opening level). A remote (CEO) entry dated
   * before the shift but booked during it is not seen as a movement here.
   */
  private async tankCrossCheck(
    s: Shift,
    countersAtClose: Record<string, number>,
    tanksAtClose: ShiftTankSnapshot[] | null,
    legacyTankAtClose: number,
  ): Promise<string[]> {
    const open = (s.pultCountersAtOpen ?? {}) as Record<string, number>;
    const cols = await this.tdb
      .repoSync(FuelColumn)
      .find({ where: { ...fillialWhere() }, withDeleted: true, select: ['id', 'tankId'] });
    // '' = the legacy Settings tank (a nozzle with no tank).
    const tankOfColumn = new Map(cols.map((c) => [String(c.id), c.tankId != null ? String(c.tankId) : '']));
    const dispensedByTank = new Map<string, number>();
    for (const id of Object.keys(open)) {
      const o = Number(open[id]);
      const c = Number(countersAtClose[id] ?? NaN);
      if (!Number.isFinite(o) || !Number.isFinite(c) || c < o) continue;
      const key = tankOfColumn.get(String(id)) ?? '';
      dispensedByTank.set(key, (dispensedByTank.get(key) ?? 0) + (c - o));
    }

    const qb = this.tdb
      .repoSync(TankEvent)
      .createQueryBuilder('e')
      .select('e.tankId', 'tankId')
      .addSelect('SUM(e.liters)', 'liters')
      .where('e.deletedAt IS NULL')
      .andWhere('e.pending = :pending', { pending: false })
      .andWhere('e.createdAt >= :from', { from: s.openedAt })
      .groupBy('e.tankId');
    scopeFillial(qb, 'e');
    const movedByTank = new Map<string, number>();
    for (const r of await qb.getRawMany<{ tankId: string | null; liters: string | number }>()) {
      movedByTank.set(r.tankId != null ? String(r.tankId) : '', Number(r.liters) || 0);
    }

    // Manual corporate refuels (no sale behind them) left their tank by hand.
    const rq = this.tdb
      .repoSync(ClientRefuel)
      .createQueryBuilder('r')
      .select('r.tankId', 'tankId')
      .addSelect('SUM(r.liters)', 'liters')
      .where('r.deletedAt IS NULL')
      .andWhere('r.saleId IS NULL')
      .andWhere('r.createdAt >= :from', { from: s.openedAt })
      .groupBy('r.tankId');
    scopeFillial(rq, 'r');
    for (const r of await rq.getRawMany<{ tankId: string | null; liters: string | number }>()) {
      const key = r.tankId != null ? String(r.tankId) : '';
      movedByTank.set(key, (movedByTank.get(key) ?? 0) - (Number(r.liters) || 0));
    }

    const out: string[] = [];
    const trace: string[] = []; // one file-log line with every tank's figures
    const check = (label: string, key: string, levelOpen: number, levelClose: number) => {
      const dispensed = dispensedByTank.get(key) ?? 0;
      if (!(dispensed > 0)) return;
      const drop = +(levelOpen - levelClose).toFixed(3);
      const moved = +(movedByTank.get(key) ?? 0).toFixed(3);
      const mismatch = +(drop - dispensed + moved).toFixed(3);
      trace.push(`${label.trim() || '(legacy)'} drop ${drop} / dispensed ${dispensed.toFixed(2)} / moved ${moved} → diff ${mismatch}`);
      const tol = Math.max(2, dispensed * 0.03);
      if (Math.abs(mismatch) <= tol) return;
      out.push(
        `⚠ Tank nomuvofiqligi${label}: tank ${drop} L pasaydi, kolonkalar ${dispensed.toFixed(2)} L quydi` +
          (moved !== 0 ? `, rezervuar harakatlari ${moved > 0 ? '+' : ''}${moved} L` : '') +
          ` (farq ${mismatch > 0 ? '+' : ''}${mismatch} L). Tekshirish tavsiya etiladi.`,
      );
    };

    // `!== 0` (not `> 0`): the level is an unclamped ledger balance, so a
    // negative opening level is a real reading; exactly 0 means "never
    // configured" and skips the legacy check.
    const legacyOpen = Number(s.tankLitersAtOpen) || 0;
    if (legacyOpen !== 0) check('', '', legacyOpen, legacyTankAtClose);

    const closeBySync = new Map((tanksAtClose ?? []).map((t) => [t.tankSyncId, t]));
    for (const atOpen of s.tanksAtOpen ?? []) {
      const atClose = closeBySync.get(atOpen.tankSyncId);
      if (!atClose) continue; // removed mid-shift — nothing to compare against
      const tank = await this.fuel.findTankBySyncId(atOpen.tankSyncId).catch(() => null);
      if (!tank) continue;
      check(
        ` (№${atOpen.number} ${atOpen.name}${atOpen.fuelCode ? ` · ${atOpen.fuelCode}` : ''})`,
        String(tank.id),
        Number(atOpen.liters) || 0,
        Number(atClose.liters) || 0,
      );
    }
    this.log.log(`shift #${s.id} tank check — ${trace.join('; ') || 'nothing dispensed'}`);
    return out;
  }

  /** Merge late-arriving 902 baselines into an OPEN shift's pultCountersAtOpen
   *  (absent keys only — an existing baseline is never overwritten). Reloads
   *  the row fresh so a concurrent update is never clobbered. Returns the shift
   *  or null when it no longer exists / is no longer open (caller stops). */
  async mergeOpenCounters(shiftId: string, add: Record<string, number>): Promise<Shift | null> {
    const s = await this.repo.findOne({ where: { id: shiftId } });
    if (!s || s.status !== 'open') return null;
    const cur = (s.pultCountersAtOpen ?? {}) as Record<string, number>;
    let changed = false;
    for (const [colId, value] of Object.entries(add)) {
      if (cur[colId] == null && Number(value) > 0) {
        cur[colId] = Number(value);
        changed = true;
      }
    }
    if (!changed) return s;
    s.pultCountersAtOpen = cur;
    return this.repo.save(s);
  }

  /** Replace ONE nozzle's open 902 in an OPEN shift (null takes it out): the row now
   *  points at another nozzle. Unlike mergeOpenCounters it may be negative — the new
   *  counter less the litres the shift had already sold through the old one. */
  async setOpenCounter(shiftId: string, columnId: string, value: number | null): Promise<void> {
    const s = await this.repo.findOne({ where: { id: shiftId } });
    if (!s || s.status !== 'open') return;
    const next = { ...(s.pultCountersAtOpen ?? {}) };
    if (value == null) delete next[columnId];
    else next[columnId] = value;
    s.pultCountersAtOpen = next;
    await this.repo.save(s);
  }

  async closePrecheck(shiftId: string) {
    const s = await this.get(shiftId);
    if (!s || s.status !== 'open') throw new BadRequestException('Shift not open');
    // Two blockers, checked the same way regardless of which page triggers the
    // close (Dashboard header, Shifts list, or a raw API call): a column that is
    // actively filling, OR a column with a finished/paused fill still on the
    // tablo (not yet Sbros'd). Closing in either state is unsafe — an in-progress
    // fill would be cut off, and an un-Sbros'd one would be auto-Sbros'd and the
    // retained fuel booked as a 'lost' sale instead of the operator's real one.
    const f = this.bus.anyFilling();
    const p = this.bus.anyPendingSbros();
    return {
      ok: !f.any && !p.any,
      anyFilling: f.any,
      fillingColumnIds: f.ids,
      fillingColumnNumbers: f.numbers,
      anySbrosPending: p.any,
      sbrosPendingColumnIds: p.ids,
      sbrosPendingColumnNumbers: p.numbers,
    };
  }

  async close(shiftId: string, userId: string) {
    const s = await this.get(shiftId);
    if (!s) throw new NotFoundException();
    if (s.status === 'closed') return s;

    // Serialize concurrent closes for this shift; combined with the re-check
    // right before commit (below) this closes the TOCTOU where a fill starts
    // during the multi-second close window and escapes reconcile / is cut off.
    if (this.closing.has(shiftId))
      throw new BadRequestException('Shift close already in progress');
    this.closing.add(shiftId);
    try {
      return await this.closeInner(shiftId, userId, s);
    } finally {
      this.closing.delete(shiftId);
    }
  }

  private async closeInner(shiftId: string, userId: string, s: Shift) {
    const pre = await this.closePrecheck(shiftId);
    if (!pre.ok) {
      // Active filling takes precedence in the message (it's the harder stop),
      // then the pending-Sbros case. Either way the close is refused here — the
      // single global gate, so /shifts, the dashboard and the API all honour it.
      if (pre.anyFilling) {
        throw new BadRequestException({
          code: 'FILLING_ACTIVE',
          message: 'Active filling on columns; stop them before closing the shift',
          fillingColumnIds: pre.fillingColumnIds,
          fillingColumnNumbers: pre.fillingColumnNumbers,
        });
      }
      throw new BadRequestException({
        code: 'SBROS_PENDING',
        message: 'A finished fill is still on a column; press Sbros before closing the shift',
        sbrosPendingColumnIds: pre.sbrosPendingColumnIds,
        sbrosPendingColumnNumbers: pre.sbrosPendingColumnNumbers,
      });
    }

    // Close-shift on the pump side too — the Sbros; and, when the station's setting asks for
    // it, a hybrid pult bridge also resets the pult's own 901 (shift litres) after it (protocol
    // v1.5; other devices get the plain Sbros). Best-effort: hardware errors
    // must NOT block the DB close, since the precheck already guaranteed no
    // fill is in progress. Wrap in a hard timeout — an unresponsive column
    // (cable unplugged, pump in alarm) can stall its driver's txChain for
    // seconds-to-minutes; we never want that to freeze the close-shift UI.
    const withTimeout = <T>(promise: Promise<T>, ms: number, fallback: T): Promise<T> =>
      Promise.race([
        promise.catch(() => fallback),
        new Promise<T>((resolve) => setTimeout(() => resolve(fallback), ms)),
      ]);
    const closeSet = await this.settings.get().catch(() => null);
    const resetShift = closeSet?.shiftCounterResetOnClose === true;
    await withTimeout(this.bus.closeShiftAll({ resetShiftCounter: resetShift }), resetShift ? 9000 : 6000, []);

    // Snapshot every connected column's lifetime counter AGAIN — the delta vs
    // `pultCountersAtOpen` is the per-shift dispensed volume per column,
    // independent of operator-recorded sales (catches both ERP sales and any
    // pult-initiated fills, even those that slipped past Sale recording).
    // 5 s hard cap for the same reason as above.
    const closeSnap = await withTimeout(
      // Best-effort + anchor fallback: a column whose live read fails gets its
      // last ACCOUNTED counter position instead of a hole, so the close
      // reconcile still runs (it can only under-claim, never mint phantom
      // fuel) and the open→close counter chain stays continuous.
      this.bus.snapshotLifetimeCountersForClose(s.pultCountersAtOpen),
      5000,
      { counters: {} as Record<string, number>, fallback: [] as number[] },
    );
    const pultCountersAtClose = closeSnap.counters;

    // Let any 'completed' handler triggered by closeShiftAll's Sbros (a final
    // fill on the tablo, force-close path) finish recording its Sale before we
    // read totals — else the reconcile would count that fill as a residual and
    // double it. The counter trust-read inside the handler now retries over
    // several seconds, so a fixed 1 s nap is racy — await the actual in-flight
    // handlers (bounded), then a short settle for their queued row writes.
    await this.bus.awaitCompletions(8000);
    await new Promise((r) => setTimeout(r, 200));

    // Shift-level reconciliation — the GUARANTEE: for every column whose 902
    // advance since shift-open exceeds the Sales recorded for the shift, insert
    // a 'lost' Sale for the residual so the Sales total == 902 dispensed exactly.
    // Runs while the shift is still 'open' (so the sale attaches to it) and uses
    // the close-time snapshot. Best-effort + capped so a pump hiccup can't block
    // the close.
    const recon = await withTimeout(this.bus.applyShiftReconcile(shiftId, pultCountersAtClose), 5000, {
      reconciled: 0,
      perColumn: [] as any[],
    });

    const u = await this.users.findById(userId);
    const set = await this.settings.get();

    // The fuel picture at close — read AFTER the reconcile above, so the 'lost'
    // sales it booked have already left their tanks.
    const closeFuel = await this.snapshotFuel();

    // Tank cross-check (independent witness), per tank — see tankCrossCheck.
    // Logged as shift comments; informational, never blocks the close.
    try {
      const warnings = await this.tankCrossCheck(
        s,
        pultCountersAtClose as Record<string, number>,
        closeFuel.tanks,
        Number(set.tankLiters) || 0,
      );
      for (const body of warnings) {
        await this.cmt.save(
          this.cmt.create({ shiftId, authorId: userId, authorName: u?.fullName ?? 'system', body }),
        );
      }
    } catch (e) {
      // never block close on the cross-check — but never lose it silently either
      this.log.warn(`shift #${shiftId} tank check failed: ${(e as Error).message}`);
    }

    // Final TOCTOU gate: a fill may have started during the long close sequence
    // (closeShiftAll + snapshots + 1 s settle). Refuse to close over it.
    const recheck = this.bus.anyFilling();
    if (recheck.any) {
      throw new BadRequestException({
        code: 'FILLING_ACTIVE',
        message: 'A fill started during close; stop it before closing the shift',
        fillingColumnIds: recheck.ids,
        fillingColumnNumbers: recheck.numbers,
      });
    }

    // Re-load the row AFTER closeShiftAll/applyShiftReconcile: that sequence
    // records the final tablo fill + reconcile 'lost' sales, whose
    // incrementTotals() bumped totalLiters/totalAmount/totalTransactions on the
    // DB row. Saving the `s` loaded at the TOP of close() wrote those counters
    // back stale — every shift silently lost exactly its close-time sales from
    // the totals (observed: counter 30 L / 1 tx short of the shift's own sales,
    // while the CEO Telegram report, which SUMs sales rows, showed the true
    // figure). Keep save() (not a targeted update()) so the sync-outbox
    // subscriber still snapshots the closed row — with CORRECT totals — for the
    // cloud/CEO. No increment can race this re-read: reconcile is awaited, the
    // TOCTOU recheck guarantees no active fill, and the 1 s settle has passed.
    const fresh = (await this.get(shiftId)) ?? s;
    fresh.status = 'closed';
    fresh.closedAt = new Date();
    fresh.closedById = userId;
    fresh.closedByName = u?.fullName ?? 'unknown';
    fresh.tankLitersAtClose = set.tankLiters;
    fresh.pricePerLiterAtClose = set.pricePerLiter;
    fresh.tanksAtClose = closeFuel.tanks;
    fresh.pricesAtClose = closeFuel.prices;
    fresh.pultCountersAtClose = pultCountersAtClose;
    const saved = await this.repo.save(fresh);
    // A close value that is not a reading of the pump must say so on the shift.
    if (closeSnap.fallback.length > 0) {
      const nums = closeSnap.fallback.map((n) => `№${n}`).join(', ');
      const body = `⚠ ${nums}: yopilishda 902 kolonkadan o'qilmadi, oxirgi yozilgan qiymat olindi.`;
      await this.cmt
        .save(this.cmt.create({ shiftId, authorId: userId, authorName: u?.fullName ?? 'system', body }))
        .catch((e) => this.log.warn(`shift #${shiftId} 902 note failed: ${(e as Error).message}`));
    }
    // warn when a column's close value is the anchor fallback (not a live 902):
    // its unbooked litres were NOT reconciled here and surface in the next shift.
    const closeLine =
      `shift #${shiftId} closed by ${fresh.closedByName} — 902: ` +
      (recon.perColumn
        .map(
          (c: { columnNumber: number; current902: number | null; diff: number | null }) =>
            `№${c.columnNumber} ${closeSnap.fallback.includes(c.columnNumber) ? 'FALLBACK ' : ''}${c.current902 ?? '—'}` +
            (c.diff != null && c.diff > 0.1 ? ` lost +${c.diff}` : ''),
        )
        .join(', ') || '—') +
      ` — lost +${recon.reconciled} L`;
    if (closeSnap.fallback.length > 0) this.log.warn(closeLine);
    else this.log.log(closeLine);

    // force-logout the operator who closed
    await this.users.setRefreshTokenId(userId, null);
    this.realtime.emitShift('closed', saved);

    return saved;
  }

  async addComment(shiftId: string, userId: string, body: string) {
    const s = await this.get(shiftId);
    if (!s) throw new NotFoundException();
    const u = await this.users.findById(userId);
    return this.cmt.save(this.cmt.create({
      shiftId, authorId: userId, authorName: u?.fullName ?? 'unknown', body,
    }));
  }

  comments(shiftId: string) {
    return this.cmt.find({ where: { ...fillialWhere(), shiftId }, order: { createdAt: 'ASC' } });
  }

  async incrementTotals(shiftId: string, liters: number, amount: number) {
    await this.repo.increment({ id: shiftId }, 'totalLiters', liters);
    await this.repo.increment({ id: shiftId }, 'totalAmount', amount);
    await this.repo.increment({ id: shiftId }, 'totalTransactions', 1);
  }

  async incrementExpenses(shiftId: string, amount: number) {
    await this.repo.increment({ id: shiftId }, 'totalExpenses', amount);
  }
}
