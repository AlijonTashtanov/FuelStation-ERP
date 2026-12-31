import { BadRequestException, forwardRef, Inject, Injectable, Logger, NotFoundException, OnModuleInit } from '@nestjs/common';
import { FuelService } from '../fuel/fuel.service';
import { PETROL_LITERS_PER_KG } from '../fuel/standard-coefficient';
import { Between, EntityManager, IsNull, LessThanOrEqual, MoreThanOrEqual } from 'typeorm';
import { TankEvent, TankEventType } from './tank-event.entity';
import { Sale } from '../sales/sale.entity';
import { ClientRefuel } from '../refuels/refuel.entity';
import { TenantDb } from '../../common/tenant/tenant-db';
import { fillialWhere } from '../fillials/fillial-context';
import { SettingsService } from '../settings/settings.service';
import { RealtimeGateway } from '../realtime/realtime.gateway';
import { UsersService } from '../users/users.service';

@Injectable()
export class TankService implements OnModuleInit {
  private readonly log = new Logger(TankService.name);
  constructor(
    private readonly tdb: TenantDb,
    @Inject(forwardRef(() => SettingsService))
    private readonly settings: SettingsService,
    private readonly realtime: RealtimeGateway,
    private readonly users: UsersService,
    @Inject(forwardRef(() => FuelService))
    private readonly fuel: FuelService,
  ) {}

  private get repo() {
    return this.tdb.repoSync(TankEvent);
  }

  /** On boot, if `Settings.avgCostPerLiter` is zero, seed it by recomputing
   *  from historical 'delivery' events: avg = totalCost / totalLiters. This
   *  lets the new weighted-average COGS calculation start from a meaningful
   *  basis instead of 0 (which would make every legacy sale look like 100%
   *  margin until the next delivery). Safe to re-run — only fires when avg
   *  is zero, so an admin can also force a recompute by zeroing the setting
   *  in DB and restarting the backend. */
  async onModuleInit() {
    // Multi-tenant: avg-cost seeding runs per tenant via the seed hook.
    if (this.tdb.multiTenant) return;
    try {
      await this.tdb.dataSource();
      const cur = await this.settings.get();
      if (Number(cur.avgCostPerLiter) > 0) return;
      const deliveries = await this.repo.find({
        where: { type: 'delivery', deletedAt: IsNull() },
      });
      const totalCost = deliveries.reduce((s, d) => s + Number(d.costAmount), 0);
      const totalLiters = deliveries.reduce((s, d) => s + Number(d.liters), 0);
      if (totalLiters <= 0 || totalCost <= 0) return;
      const seed = +(totalCost / totalLiters).toFixed(2);
      cur.avgCostPerLiter = seed;
      await this.settings.update({ avgCostPerLiter: seed });
      this.log.log(
        `Seeded avgCostPerLiter from ${deliveries.length} historical deliveries: ${seed} so'm/L`,
      );
    } catch (e: any) {
      this.log.warn(`avgCostPerLiter seed failed: ${e.message}`);
    }
  }

  async list(opts: { page?: number; limit?: number; from?: Date; to?: Date; tankId?: string } = {}) {
    const page = Math.max(1, opts.page ?? 1);
    const limit = Math.min(Math.max(1, opts.limit ?? 50), 500);
    // Date range filter on createdAt (event timestamp). Either bound may be
    // absent — fall back to half-open ranges or no filter.
    const where: any = { ...fillialWhere() };
    if (opts.tankId) where.tankId = opts.tankId;
    if (opts.from && opts.to) where.createdAt = Between(opts.from, opts.to);
    else if (opts.from) where.createdAt = MoreThanOrEqual(opts.from);
    else if (opts.to) where.createdAt = LessThanOrEqual(opts.to);
    const [items, total] = await this.repo.findAndCount({
      where,
      order: { createdAt: 'DESC' },
      skip: (page - 1) * limit,
      take: limit,
    });
    return { items, total, page, limit };
  }

  async record(opts: {
    type: TankEventType;
    /** Benzin ERP: the tank this event moves. Omitted/null → the legacy single
     *  Settings tank (a station with no tanks configured yet). */
    tankId?: string | null;
    liters: number;
    /** Stock-take ('inventory' only): the measured absolute level. When given,
     *  `liters` is IGNORED and derived as measured − current level at write time. */
    measuredLiters?: number;
    costAmount?: number;
    supplier?: string;
    documentNumber?: string;
    note?: string;
    authorId: string;
    /** Set on a reversing entry (storno) — the original's syncId. Default null. */
    reversalOf?: string | null;
    /** The coefficient of the row a correction belongs to; else the product's. */
    litersPerKg?: number | null;
    /** When false, skip the delivery weighted-average roll. Corrections pass
     *  false: a reversal can't cleanly un-roll a weighted average, so the
     *  correction flow leaves COGS untouched rather than double-counting it. */
    rollAvgCost?: boolean;
  }) {
    const u = await this.users.findById(opts.authorId);
    // Snapshot the level BEFORE the event so each row carries its own
    // before→after (like the price-history audit trail). Also snapshot the
    // current litres-per-kg coefficient so the tonnes view of this row never
    // drifts when the settings coefficient is later adjusted.
    const set = await this.settings.get();
    // Throws 404 for an unknown tank — nothing is booked against a tank that
    // is not there.
    const tank = await this.fuel.tankRef(opts.tankId);
    const before = await this.fuel.tankLevel(tank.tankId);
    // The tank's own product coefficient (petrol ≠ diesel); the Settings one is
    // the fallback for a tank with no product.
    const litersPerKg =
      opts.litersPerKg ?? (await this.fuel.litersPerKgForTank(tank.tankId)) ?? (Number(set.lpgLitersPerKg) || PETROL_LITERS_PER_KG);
    // Stock-take: the operator reports what they MEASURED, not a delta — the
    // delta is derived here against the level at write time (not the page
    // snapshot), so sales landing while the dialog was open can't skew it. A
    // zero delta is still recorded: "measured, matched" is a valid audit trail.
    const liters =
      opts.type === 'inventory' && opts.measuredLiters != null
        ? +(Number(opts.measuredLiters) - before).toFixed(3)
        : Number(opts.liters);
    // For a delivery with a known cost, update the wholesale weighted-average
    // BEFORE adjusting the tank level — so the formula uses the pre-delivery
    // litres as the "current" weighting. Subsequent sales use this average as
    // their COGS basis (see StatisticsService.pnl).
    if (
      opts.rollAvgCost !== false &&
      opts.type === 'delivery' &&
      (opts.costAmount ?? 0) > 0 &&
      liters > 0
    ) {
      await this.fuel.updateAvgCostOnDelivery(tank.tankId, liters, Number(opts.costAmount));
    }
    const newLevel = await this.fuel.adjustTank(tank.tankId, liters);
    const ev = await this.repo.save(this.repo.create({
      type: opts.type,
      ...tank,
      liters,
      litersBefore: before,
      litersAfter: newLevel,
      litersPerKg,
      costAmount: opts.costAmount ?? 0,
      supplier: opts.supplier ?? null,
      documentNumber: opts.documentNumber ?? null,
      note: opts.note ?? null,
      reversalOf: opts.reversalOf ?? null,
      authorId: opts.authorId,
      authorName: u?.fullName ?? 'unknown',
    }));
    this.fuel.emitTank(tank.tankId, newLevel);
    return ev;
  }

  /** Correct a mistaken tank event WITHOUT mutating history: append a reversing
   *  entry (storno) that exactly cancels the original, and — when a corrected
   *  quantity is given — a fresh event with the right value. Both are ordinary
   *  appends, so the tank balance self-adjusts through `adjustTank` and both
   *  rows sync to the cloud like any other insert; no later row is touched.
   *  Average cost is deliberately left alone (see `rollAvgCost`). */
  async correct(opts: {
    originalId: string;
    reason: string;
    correctLiters?: number;
    authorId: string;
  }) {
    const reason = opts.reason?.trim();
    if (!reason) throw new BadRequestException('reason is required');

    const original = await this.repo.findOne({
      where: { ...fillialWhere(), id: opts.originalId },
    });
    if (!original) throw new NotFoundException('tank event not found');
    // A remote (CEO) row this station has not booked yet has moved nothing in
    // the ledger — reversing it would subtract litres that were never added.
    if (original.pending) throw new BadRequestException('event not booked yet');
    // A storno row is itself a correction — reversing it would only re-create
    // the original mistake, so refuse.
    if (original.reversalOf) throw new BadRequestException('cannot correct a reversal entry');
    // Idempotency / double-click guard: one event can be reversed at most once.
    const already = original.syncId
      ? await this.repo.findOne({
          where: { ...fillialWhere(), reversalOf: original.syncId },
        })
      : null;
    if (already) throw new BadRequestException('event already corrected');

    // 1) Reversing entry — exact inverse of litres AND money, tagged with the
    //    original's syncId so the UI pairs them and never offers to re-storno it.
    const storno = await this.record({
      type: 'manual_adjust',
      tankId: original.tankId, // a correction always lands on the original's tank
      liters: -Number(original.liters),
      costAmount: -Number(original.costAmount),
      note: `Storno #${original.id}: ${reason}`,
      reversalOf: original.syncId,
      litersPerKg: original.litersPerKg,
      rollAvgCost: false,
      authorId: opts.authorId,
    });

    // 2) Optional re-entry with the corrected quantity, same type as the
    //    original. For a delivery, carry the original's per-litre price so the
    //    money stays proportional; supplier/document are copied through.
    let reentry: TankEvent | undefined;
    const cl = Number(opts.correctLiters);
    if (opts.correctLiters != null && cl !== 0) {
      const perL =
        Number(original.liters) !== 0 ? Number(original.costAmount) / Number(original.liters) : 0;
      reentry = await this.record({
        type: original.type,
        tankId: original.tankId,
        liters: cl,
        costAmount: original.type === 'delivery' ? +(cl * perL).toFixed(2) : 0,
        supplier: original.supplier ?? undefined,
        documentNumber: original.documentNumber ?? undefined,
        note: `Tuzatildi (asl #${original.id})`,
        litersPerKg: original.litersPerKg,
        rollAvgCost: false,
        authorId: opts.authorId,
      });
    }
    return { storno, reentry };
  }

  /**
   * BOOK a pending row — a delivery, a stock-take, or a storno (`reversalOf`) —
   * that the CEO panel inserted into tank_events remotely (`pending = true`,
   * level fields 0; see TankEvent.pending). The panel knows the paperwork, not
   * the ledger; this station is the ledger's only writer and books the row here
   * exactly as record() books a local one: avg-cost roll (delivery with a cost),
   * atomic level adjust, before/after snapshot, coefficient snapshot,
   * `pending=false`. The adjust and the row save run in ONE transaction, so a
   * crash can never move the level without flipping the flag (a retry would
   * otherwise book it twice). `save()` fires the outbox, so on an edge the
   * booked row pushes back and the cloud copy completes.
   *
   * The station has no veto over the director's entry. A row that can no
   * longer be booked (its original is gone, or the operator storno'd the same
   * event first — the intent is already satisfied) is soft-deleted, so the
   * panel's provisional row simply disappears.
   */
  async completePending(row: TankEvent): Promise<'booked' | 'skipped' | 'dropped'> {
    if (!row.pending) return 'skipped';
    let liters = Number(row.liters);
    // Remote stock-take: the director reported the MEASURED level and `liters`
    // is still 0 — the delta is derived inside the transaction (see below).
    const stockTake = row.type === 'inventory' && row.measuredLiters != null;
    // A storno with no tank named lands on its original's tank.
    let inheritedTankId: string | null | undefined;
    if (row.reversalOf) {
      const original = await this.repo.findOne({
        where: { ...fillialWhere(), syncId: row.reversalOf },
      });
      if (!original) return this.dropPending(row, 'original_not_found');
      inheritedTankId = original.tankId;
      const other = await this.repo.findOne({
        where: { ...fillialWhere(), reversalOf: row.reversalOf, pending: false },
      });
      if (other) return this.dropPending(row, 'already_corrected');
    } else if (stockTake) {
      if (!(Number(row.measuredLiters) >= 0)) return this.dropPending(row, 'invalid_remote_row');
    } else if (row.type !== 'delivery' || !(liters > 0)) {
      return this.dropPending(row, 'invalid_remote_row');
    }

    // Benzin ERP: the panel names the tank by its cross-DB syncId — the bigint
    // `tankId` on a pulled row is the CLOUD's local id and means nothing here.
    // No syncId → the legacy Settings tank. A tank this station does not have
    // cannot be booked against, so the row is dropped like any unbookable one.
    let tankId: string | null = null;
    if (row.tankSyncId) {
      const local = await this.fuel.findTankBySyncId(row.tankSyncId);
      if (!local) return this.dropPending(row, 'tank_not_found');
      tankId = local.id;
      row.tankName = local.name;
    } else if (inheritedTankId != null) {
      const ref = await this.fuel.tankRef(inheritedTankId).catch(() => null);
      if (!ref) return this.dropPending(row, 'tank_not_found');
      tankId = ref.tankId;
      row.tankSyncId = ref.tankSyncId;
      row.tankName = ref.tankName;
      row.fuelCode = ref.fuelCode;
    }
    row.tankId = tankId;

    const set = await this.settings.get();
    const before = await this.fuel.tankLevel(tankId);
    if (row.type === 'delivery' && !row.reversalOf && Number(row.costAmount) > 0) {
      await this.fuel.updateAvgCostOnDelivery(tankId, liters, Number(row.costAmount));
    }
    await this.tdb.dataSourceSync().transaction(async (mgr) => {
      // Stock-take: read the level INSIDE the transaction so it shares one
      // snapshot with the sales/movements sums in remoteStockTakeDelta — the
      // pre-transaction `before` could disagree with them if a sale committed in
      // between, which would double-count that sale in the derived delta. The
      // atomic adjust below then applies the delta to the live value, staying
      // correct even if a sale commits after the snapshot. (A delivery's delta is
      // fixed, so it keeps the pre-transaction `before` as its basis.)
      const basis = stockTake ? await this.fuel.tankLevel(tankId, mgr) : before;
      if (stockTake) {
        liters = await this.remoteStockTakeDelta(row, basis, mgr);
        row.liters = liters;
      }
      const newLevel = await this.fuel.adjustTank(tankId, liters, mgr);
      // Derive litersBefore from the post-adjust level (newLevel − delta), NOT the
      // snapshot: adjustTank's atomic +delta runs against the LIVE value, so a sale
      // committing mid-booking would leave a snapshot `before` disagreeing with
      // `after` on this row. newLevel − liters is the level immediately before this
      // event by construction → litersBefore + liters = litersAfter always holds.
      row.litersBefore = +(newLevel - liters).toFixed(3);
      row.litersAfter = newLevel;
      if (row.litersPerKg == null) {
        row.litersPerKg = (await this.fuel.litersPerKgForTank(tankId)) ?? (Number(set.lpgLitersPerKg) || PETROL_LITERS_PER_KG);
      }
      row.pending = false;
      await mgr.getRepository(TankEvent).save(row);
    });
    this.fuel.emitTank(tankId, Number(row.litersAfter));
    return 'booked';
  }

  /**
   * Signed delta for a REMOTE stock-take. The director measured the tank at
   * (about) `row.createdAt`, but this station books the row later — a minute
   * online, hours offline — and sales keep moving the ledger in between.
   * Deriving the delta against the CURRENT level would silently erase those
   * sales (the level would snap back to the reading), so the level AT ENTRY
   * TIME is reconstructed first:
   *     level(T) = level(now) + litres sold after T + manual refuels after T
   *                − tank movements booked after T
   * and delta = measured − level(T). Applying it now yields exactly
   * measured + movements − sales: the true current level given the reading.
   * With nothing sold or booked since, this is the terminal's own
   * `measured − before`. "Booked after T" = `updatedAt > T` on non-pending rows
   * (a remote row's updatedAt is its booking time; a local row's equals its
   * createdAt). Query builders, not raw `.query`, so the Date binds on SQLite.
   */
  private async remoteStockTakeDelta(row: TankEvent, before: number, mgr: EntityManager): Promise<number> {
    const since = row.createdAt;
    // Only THIS tank's sales and movements count (row.tankId is already the
    // resolved local id; null = the legacy tank, i.e. rows with no tank).
    const tid = row.tankId;
    const soldQb = mgr
      .getRepository(Sale)
      .createQueryBuilder('s')
      .select('COALESCE(SUM(s.liters), 0)', 'sum')
      .where('s.fillialId = :fid AND s.soldAt > :since', { fid: row.fillialId, since });
    if (tid != null) soldQb.andWhere('s.tankId = :tid', { tid });
    else soldQb.andWhere('s.tankId IS NULL');
    const sold = await soldQb.getRawOne<{ sum: string | number }>();
    const movedQb = mgr
      .getRepository(TankEvent)
      .createQueryBuilder('e')
      .select('COALESCE(SUM(e.liters), 0)', 'sum')
      .where('e.fillialId = :fid AND e.pending = 0 AND e.updatedAt > :since', { fid: row.fillialId, since });
    if (tid != null) movedQb.andWhere('e.tankId = :tid', { tid });
    else movedQb.andWhere('e.tankId IS NULL');
    const moved = await movedQb.getRawOne<{ sum: string | number }>();
    // Benzin ERP: a MANUAL corporate refuel draws its litres from a tank too
    // (RefuelsService.create → adjustTank) without a sale or a tank event, so
    // it is a third way the level moved since T. A pump-originated refuel
    // (saleId / saleSyncId set) is already in `sold`.
    const manualQb = mgr
      .getRepository(ClientRefuel)
      .createQueryBuilder('r')
      .select('COALESCE(SUM(r.liters), 0)', 'sum')
      .where('r.fillialId = :fid AND r.filledAt > :since', { fid: row.fillialId, since })
      .andWhere('r.saleId IS NULL AND r.saleSyncId IS NULL');
    if (tid != null) manualQb.andWhere('r.tankId = :tid', { tid });
    else manualQb.andWhere('r.tankId IS NULL');
    const manual = await manualQb.getRawOne<{ sum: string | number }>();
    const levelAtEntry = before + Number(sold?.sum ?? 0) + Number(manual?.sum ?? 0) - Number(moved?.sum ?? 0);
    return +(Number(row.measuredLiters) - levelAtEntry).toFixed(3);
  }

  private async dropPending(row: TankEvent, reason: string): Promise<'dropped'> {
    // error level: unreachable through the panel's own validation, so if it
    // happens cloud and station disagree — let the relay surface it.
    this.log.error(`remote tank row ${row.syncId} cannot be booked (${reason}) — dropping`);
    await this.repo.softRemove(row); // → outbox delete → the panel's row disappears
    return 'dropped';
  }

  async snapshot() {
    const set = await this.settings.get();
    return {
      tankLiters: Number(set.tankLiters),
      tankCapacityLiters: Number(set.tankCapacityLiters),
      lpgLitersPerKg: Number(set.lpgLitersPerKg) || PETROL_LITERS_PER_KG,
      pricePerLiter: Number(set.pricePerLiter),
      minFillLiters: Number(set.minFillLiters),
      maxFillLiters: Number(set.maxFillLiters),
      // Benzin ERP: the real stock — one entry per storage tank, labelled with
      // its product. The top-level tankLiters/pricePerLiter above are the legacy
      // single-tank values, meaningful only while no tank is configured.
      tanks: await this.fuel.listTanks(),
    };
  }
}
