import { BadRequestException, Inject, Injectable, Logger, NotFoundException, forwardRef } from '@nestjs/common';
import { Between, MoreThanOrEqual, Raw } from 'typeorm';
import { Sale, PaymentMethod, PaymentLine } from './sale.entity';
import { fillialWhere, scopeFillial } from '../fillials/fillial-context';
import { ShiftsService } from '../shifts/shifts.service';
import { SettingsService } from '../settings/settings.service';
import { RealtimeGateway } from '../realtime/realtime.gateway';
import { ClientsService } from '../clients/clients.service';
import { RefuelsService } from '../refuels/refuels.service';
import { TenantDb } from '../../common/tenant/tenant-db';
import { SaleExclusionsService } from '../sale-exclusions/sale-exclusions.service';
import { StationPolicyService, clampToFloor } from '../station-policy/station-policy.service';
import { isSqlite } from '../../common/config/db-type';
import { chainStoreFor, derive902ForItems } from './sales902';
import { PullCursor } from '../sync/pull-cursor.entity';
import { FuelService } from '../fuel/fuel.service';

/** `sync_pull_cursor` marker: see SalesService.trkTrustedAfterId. */
const GAP_ROWS_LOST_MARKER = 'sales:gap-rows-lost-after-id';

/** SQL predicate: does the `payments` JSON array contain a line paid with
 *  :pm? Driver-aware — MySQL JSON functions vs SQLite json_each (edge). */
const paymentsHasMethod = (paymentsCol: string) =>
  isSqlite
    ? `EXISTS (SELECT 1 FROM json_each(${paymentsCol}) WHERE json_extract(value, '$.method') = :pm)`
    : `JSON_CONTAINS(${paymentsCol}, JSON_OBJECT('method', :pm))`;

@Injectable()
export class SalesService {
  private readonly log = new Logger(SalesService.name);

  constructor(
    private readonly tdb: TenantDb,
    @Inject(forwardRef(() => ShiftsService))
    private readonly shifts: ShiftsService,
    @Inject(forwardRef(() => SettingsService))
    private readonly settings: SettingsService,
    private readonly realtime: RealtimeGateway,
    private readonly clients: ClientsService,
    @Inject(forwardRef(() => RefuelsService))
    private readonly refuels: RefuelsService,
    private readonly exclusions: SaleExclusionsService,
    private readonly policy: StationPolicyService,
    @Inject(forwardRef(() => FuelService))
    private readonly fuel: FuelService,
  ) {}

  private get repo() {
    return this.tdb.repoSync(Sale);
  }

  /** The id of the most recent (non-deleted) sale on a column — a trace anchor
   *  stamped on device events (the last transaction before a discontinuity). */
  async lastSaleId(columnId: string): Promise<string | null> {
    const row = await this.repo.findOne({
      where: { columnId },
      order: { soldAt: 'DESC' },
      select: ['id'],
    });
    return (row as any)?.id ?? null;
  }

  /** The newest sale of a column by INSERTION order (0 = none). */
  async maxSaleId(columnId: string): Promise<string> {
    const row = await this.repo
      .createQueryBuilder('s')
      .select('MAX(s.id)', 'id')
      .where('s.columnId = :c', { c: columnId })
      .getRawOne<{ id: string | number | null }>();
    return String(row?.id ?? 0);
  }

  /** The most recent sale on a column that carries a 902 reading — the anchor the
   *  Sbros-time / reconnect gap reconcile measures from. Returns its id + 902 so
   *  the caller can compute `gap = current902 − l902 − (litres of sales inserted
   *  strictly AFTER this row, by id)`. Anchoring on the last RECORDED sale
   *  (not the `fuel_columns` baseline + a timestamp window) avoids the boundary
   *  double-subtraction that under-reported the gap. Null if none. */
  async lastSale902(columnId: string, afterSaleId?: string | number | null): Promise<{ id: string; l902: number; soldAt: string } | null> {
    const row = await this.repo
      .createQueryBuilder('s')
      .select(['s.id AS id', 's.lifetimeCounterL AS l902', 's.soldAt AS soldAt'])
      .where('s.deletedAt IS NULL')
      .andWhere('s.columnId = :c', { c: columnId })
      // Strictly positive: a 0 stamped here is a Sbros-settle-window read
      // artifact (see readTrustedCounter), not a real counter position.
      // Anchoring on a 0 made the next gap look like the ENTIRE counter
      // (2026-07-04 30 L / 07-06 21 L incidents: gap > sanity cap → reconcile
      // refused → real fuel swallowed). Skipping it anchors on the last GOOD
      // sale; litersAfterSaleForColumn bridges the zero-stamped rows, so the
      // gap self-heals to the exact unrecorded litres at the next clean read.
      .andWhere('s.lifetimeCounterL > 0')
      // Sales of the nozzle this row pointed at before (FuelColumn.counterFromSaleId).
      .andWhere('s.id > :afterId', { afterId: afterSaleId ?? 0 })
      .orderBy('s.soldAt', 'DESC')
      // soldAt is datetime(0) — whole-second. At one Sbros the 'lost' sale and the
      // transaction share the same second; the transaction is inserted AFTER
      // (higher id) and carries the TRUE post-fill 902. Tiebreak on id DESC so we
      // anchor on it, not the lost row — else the next gap is overstated by the
      // fill volume and a phantom 'lost' sale is minted.
      .addOrderBy('s.id', 'DESC')
      .limit(1)
      .getRawOne<{ id: string; l902: string; soldAt: string | Date }>();
    if (!row?.l902) return null;
    return { id: String(row.id), l902: Number(row.l902), soldAt: String(row.soldAt ?? '') };
  }

  /** Σ litres of this column's sales inserted STRICTLY AFTER the given sale row
   *  (by id — insertion order). The wire-gap reconcile subtracts this from the
   *  counter delta to cover sales recorded after its anchor (e.g. one whose own
   *  902 read failed, so it can't be the anchor itself). id-based on purpose:
   *  `soldAt` is datetime(0), and every Sbros reconcile writes a lost+transaction
   *  PAIR within one second — a `soldAt >=` window counted the anchor's EARLIER
   *  same-second sibling as "recorded after" and under-reported the next gap by
   *  exactly the lost volume (negative gap → real offline fuel silently skipped). */
  async litersAfterSaleForColumn(columnId: string, afterSaleId: string | number): Promise<number> {
    const row = await this.repo
      .createQueryBuilder('s')
      .select('COALESCE(SUM(s.liters), 0)', 'liters')
      .where('s.deletedAt IS NULL')
      .andWhere('s.columnId = :c', { c: columnId })
      .andWhere('s.id > :afterId', { afterId: afterSaleId })
      .getRawOne<{ liters: string }>();
    return Number(row?.liters ?? 0);
  }

  /** Real tender types the operator may use (single or in a split). Excludes
   *  'debt' (corporate ledger) and 'mixed' (a summary label, not a real tender). */
  private static readonly EDITABLE_METHODS: PaymentLine['method'][] = [
    'cash', 'card', 'click', 'payme', 'oson', 'humo', 'transfer',
  ];

  /** Validate + normalize a split-payment breakdown against the sale total.
   *  - drops zero/negative lines and merges duplicates of the same method
   *  - every line must be a real (non-debt) tender
   *  - the line amounts must sum to `total` (±1 so'm rounding tolerance)
   *  Returns `null` for an empty/absent split (→ caller uses single method),
   *  or the cleaned lines. Throws BadRequest on an invalid (non-summing) split. */
  private normalizePayments(lines: PaymentLine[] | null | undefined, total: number): PaymentLine[] | null {
    if (!Array.isArray(lines) || lines.length === 0) return null;
    const merged = new Map<PaymentLine['method'], number>();
    for (const l of lines) {
      const method = l?.method;
      const amount = Math.round(Number(l?.amount));
      if (!SalesService.EDITABLE_METHODS.includes(method as any)) {
        throw new BadRequestException("To'lov turi noto'g'ri");
      }
      if (!Number.isFinite(amount) || amount <= 0) continue;
      merged.set(method, (merged.get(method) ?? 0) + amount);
    }
    const out: PaymentLine[] = [...merged.entries()].map(([method, amount]) => ({ method, amount }));
    if (out.length === 0) return null;
    const sum = out.reduce((s, l) => s + l.amount, 0);
    if (Math.abs(sum - Math.round(total)) > 1) {
      throw new BadRequestException("To'lovlar yig'indisi umumiy summaga teng emas");
    }
    return out;
  }

  /** Derive the `paymentMethod` summary label from a normalized split:
   *  a single tender → that method; several distinct tenders → 'mixed'. */
  private labelForPayments(lines: PaymentLine[]): PaymentMethod {
    return lines.length === 1 ? lines[0].method : 'mixed';
  }

  /** Re-anchor a split that was entered against the TARGET/preview total to the
   *  fill's ACTUAL amount: keep the leading tender(s) as the operator set them and
   *  let the LAST tender absorb the difference — the same "first tender fixed,
   *  remainder auto-fills" model the fill modal uses. The pump's firmware cut +
   *  rounding make actual ≠ target by a few so'm, and without this the sum check
   *  in normalizePayments rejects the split and the sale silently degrades to a
   *  single method. No-op when the split already sums to the actual amount. */
  private reanchorSplitToTotal(lines: PaymentLine[], total: number): PaymentLine[] {
    const t = Math.round(total);
    if (lines.length <= 1) return [{ method: lines[0].method, amount: t }];
    const head = lines.slice(0, -1).map((l) => ({
      method: l.method,
      amount: Math.max(0, Math.round(Number(l.amount) || 0)),
    }));
    const headSum = head.reduce((s, l) => s + l.amount, 0);
    // Fixed head already meets/exceeds the real total → the trailing tender would
    // be ≤ 0; collapse to the first tender for the whole amount.
    if (headSum >= t) return [{ method: lines[0].method, amount: t }];
    return [...head, { method: lines[lines.length - 1].method, amount: t - headSum }];
  }

  /** Correct a sale's payment — a single method OR a split breakdown — but ONLY
   *  while it still belongs to the current OPEN shift (operators fix mis-taps
   *  before close; past shifts are locked for audit). Corporate (client) sales
   *  are excluded because their payment is bound to the client's debt ledger. */
  async updatePayment(id: string, patch: { paymentMethod?: PaymentMethod; payments?: PaymentLine[] | null }): Promise<Sale> {
    const sale = await this.repo.findOne({ where: { ...fillialWhere(), id } });
    if (!sale) throw new NotFoundException('Sotuv topilmadi');
    // NB: corporate (client) sales used to be refused outright here. They are
    // editable now — the operator mis-taps the tender on a corporate fill just as
    // easily as on a retail one — but the linked refuel's settlement flag is
    // moved with it below, so the client's ledger never disagrees with the sale.
    // 'lost' (reconcile-recovered) rows are exempt from the open-shift lock:
    // they are minted at shift CLOSE with no payment attribution, so the only
    // moment anyone can classify the tender is after the shift is closed.
    if (sale.reason !== 'lost') {
      const activeShiftId = await this.shifts.getCurrentOpenShiftId();
      if (!activeShiftId || sale.shiftId !== activeShiftId) {
        throw new BadRequestException("Faqat ochiq smenadagi sotuvning to'lov turini o'zgartirish mumkin");
      }
    }

    const split = this.normalizePayments(patch.payments, Number(sale.amount));
    if (split) {
      sale.payments = split;
      sale.paymentMethod = this.labelForPayments(split);
    } else {
      const method = patch.paymentMethod;
      // 'debt' is a real choice ONLY for a corporate sale — it is the client's
      // ledger that carries it. On a retail row there would be nobody to owe it,
      // so it stays out of EDITABLE_METHODS and is admitted only here.
      const allowed =
        SalesService.EDITABLE_METHODS.includes(method as any) || (method === 'debt' && !!sale.clientId);
      if (!method || !allowed) {
        throw new BadRequestException("To'lov turi noto'g'ri");
      }
      sale.paymentMethod = method;
      sale.payments = null;
    }
    const saved = await this.repo.save(sale);

    // Corporate sale → mirror the tender onto the linked refuel ('debt' = still
    // owed, any real tender / split = settled at the pump), the same mapping
    // recordCompletedFill applies when it mints the row. Never fatal: the sale is
    // the source of truth, a ledger hiccup must not lose the correction.
    if (saved.clientId) {
      await this.refuels
        .syncSalePaymentStatus(saved.id, saved.paymentMethod === 'debt' ? 'debt' : 'paid', saved.paymentMethod)
        .catch((e: any) =>
          this.log.error(`Sale ${saved.id}: payment corrected but refuel sync failed: ${e.message}`),
        );
    }
    return saved;
  }

  /** Correct the CLIENT on a sale — attach one to a retail row, swap it, or clear
   *  it — and move the corporate ledger with it. Same open-shift window as the
   *  payment correction (past shifts stay locked for audit).
   *
   *  Not wrapped in a DB transaction, matching recordCompletedFill (the path that
   *  mints these rows): the sale row is saved first, then the ledger is moved. A
   *  failure in the ledger step propagates so the operator sees it, and a retry
   *  converges — applySaleClientChange keys off the CURRENT refuel row, not off
   *  what the sale used to say. */
  async updateClient(id: string, patch: { clientId?: string | null; vehiclePlate?: string | null }): Promise<Sale> {
    const sale = await this.repo.findOne({ where: { ...fillialWhere(), id } });
    if (!sale) throw new NotFoundException('Sotuv topilmadi');
    if (sale.reason !== 'lost') {
      const activeShiftId = await this.shifts.getCurrentOpenShiftId();
      if (!activeShiftId || sale.shiftId !== activeShiftId) {
        throw new BadRequestException('Faqat ochiq smenadagi sotuvning mijozini o‘zgartirish mumkin');
      }
    }

    // Tri-state: key absent = keep the current client (a plate-only correction),
    // null / '' = detach it. Without this a `{ vehiclePlate }` request would read
    // as "clear the client" and silently unwind the ledger.
    const nextId =
      patch.clientId === undefined ? (sale.clientId ?? null) : patch.clientId || null;
    // A 'debt' sale is an entry in someone's ledger — clearing the client would
    // leave a debt nobody is charged for. Make the operator pick a real tender
    // first (the payment cell) instead of silently rewriting it here.
    if (!nextId && sale.paymentMethod === 'debt') {
      throw new BadRequestException(
        'Qarz sotuvdan mijozni olib tashlash uchun avval to‘lov turini o‘zgartiring',
      );
    }

    const client = nextId ? await this.clients.get(nextId) : null;
    if (nextId && !client) throw new NotFoundException('Mijoz topilmadi');

    const clientChanged = (sale.clientId ?? null) !== nextId;
    // Plate: an explicit value always wins. Otherwise a plate that belonged to
    // the PREVIOUS client is dropped — it is not in the new client's registry,
    // and carrying it over would attribute another company's truck to this sale.
    const plate =
      patch.vehiclePlate !== undefined
        ? patch.vehiclePlate?.trim().toUpperCase() || null
        : clientChanged
          ? null
          : sale.vehiclePlate;

    sale.clientId = nextId;
    sale.clientName = client?.name ?? null;
    sale.vehiclePlate = plate;
    const saved = await this.repo.save(sale);

    await this.refuels.applySaleClientChange({
      saleId: saved.id,
      saleSyncId: saved.syncId,
      to: client ? { clientId: client.id, clientName: client.name } : null,
      vehiclePlate: plate,
      liters: Number(saved.liters),
      amount: Number(saved.amount),
      pricePerLiter: Number(saved.pricePerLiter),
      fuelCode: saved.fuelCode,
      fuelName: saved.fuelName,
      paymentStatus: saved.paymentMethod === 'debt' ? 'debt' : 'paid',
      paymentMethod: saved.paymentMethod,
      operatorId: saved.operatorId,
      operatorName: saved.operatorName,
      filledAt: saved.soldAt,
    });
    return saved;
  }

  /** One-shot correction from the Sales row-edit modal: attribution (client +
   *  plate) AND payment in a SINGLE request. It delegates to the two primitives
   *  above, so every rule they enforce (open-shift lock, ledger move, debt/tender
   *  guards) still applies exactly once — the only thing added here is the ORDER,
   *  which matters in both directions:
   *    • switching TO 'debt' needs the client attached FIRST — updatePayment
   *      refuses a debt with nobody to charge;
   *    • detaching the client needs the tender changed FIRST — updateClient
   *      refuses to strand a 'debt' row without a client.
   *  Keys are tri-state exactly like the primitives: an omitted key keeps the
   *  current value, `null` clears it, so an untouched field is never rewritten. */
  async updateSale(
    id: string,
    patch: {
      clientId?: string | null;
      vehiclePlate?: string | null;
      paymentMethod?: PaymentMethod;
      payments?: PaymentLine[] | null;
    },
  ): Promise<Sale> {
    const wantsAttribution = patch.clientId !== undefined || patch.vehiclePlate !== undefined;
    const wantsPayment = patch.paymentMethod !== undefined || patch.payments !== undefined;

    if (!wantsAttribution && !wantsPayment) {
      const sale = await this.repo.findOne({ where: { ...fillialWhere(), id } });
      if (!sale) throw new NotFoundException('Sotuv topilmadi');
      return sale;
    }

    const attribution = () =>
      this.updateClient(id, { clientId: patch.clientId, vehiclePlate: patch.vehiclePlate });
    const payment = () =>
      this.updatePayment(id, { paymentMethod: patch.paymentMethod, payments: patch.payments });

    // A split is made of REAL tenders only, so a split can never land on 'debt'.
    const toDebt = !patch.payments?.length && patch.paymentMethod === 'debt';

    let sale: Sale | null = null;
    if (wantsAttribution && toDebt) sale = await attribution();
    if (wantsPayment) sale = await payment();
    if (wantsAttribution && !toDebt) sale = await attribution();
    return sale as Sale;
  }

  async recordCompletedFill(opts: {
    columnId: string;
    columnNumber?: number;
    shiftId: string | null;
    operatorId: string | null;
    operatorName: string | null;
    clientId: string | null;
    vehiclePlate: string | null;
    paymentMethod: PaymentMethod | null;
    liters: number;
    amount: number;
    pricePerLiter: number;
    // Where the fill was COMMANDED FROM:
    //   'pos' — operator drove the fill from the ERP modal (Doza+Pusk sent
    //           over the wire by the backend)
    //   'trk' — fill happened on the column itself: operator pressed PUSK on
    //           the pult, or backend was offline and the counter delta caught
    //           a missed fill on reconnect
    //   'lost' — a counter gap detected at Sbros that no recorded sale
    //           accounts for: the pump dispensed while the ERP was offline
    //           (power cut, network down, crash). Reconstructed from the
    //           lifetime-counter delta so totals stay honest.
    //   null  — pre-feature legacy rows (ignored for routing decisions)
    reason: 'pos' | 'trk' | 'lost' | null;
    /** Pult 902 (lifetime L) read at Sbros, right after this fill. */
    lifetimeCounterL?: number | null;
    /** Optional split-payment breakdown (non-corporate only). When valid, it
     *  overrides `paymentMethod` with the derived label ('mixed' for >1 method)
     *  and is stored on the row; an invalid/empty split falls back to the single
     *  `paymentMethod`. Ignored for corporate (clientId) sales. */
    payments?: PaymentLine[] | null;
  }) {
    if (opts.liters <= 0) return null; // ignore zero fills

    // Resolve the split (non-corporate only). A bad split must NOT lose the sale,
    // so on validation failure we log and fall back to the single method.
    let payments: PaymentLine[] | null = null;
    let paymentMethod: PaymentMethod | null = opts.paymentMethod;
    // Split applies whether or not a client is attached: a split is between REAL
    // tenders (cash/card/…, never debt), so a corporate fill paid via a split was
    // settled at the pump — recorded as 'paid', not added to the client's debt
    // (see the refuel paymentStatus below, which keys off opts.paymentMethod).
    if (opts.payments?.length) {
      try {
        // Re-anchor to the ACTUAL fill amount first — the split was entered against
        // the target/preview total, which differs by a few so'm after the firmware
        // cut. Otherwise the sum check below would reject it and drop the split.
        const reanchored = this.reanchorSplitToTotal(opts.payments, opts.amount);
        payments = this.normalizePayments(reanchored, opts.amount);
        if (payments) paymentMethod = this.labelForPayments(payments);
      } catch (e: any) {
        this.log.warn(`Invalid split for column ${opts.columnId}, recording single method: ${e.message}`);
      }
    }

    // Resolve the client snapshot (name) once so we can denormalize it onto
    // the sale row and reuse it when creating the linked ClientRefuel below.
    let clientName: string | null = null;
    if (opts.clientId) {
      const c = await this.clients.get(opts.clientId);
      clientName = c?.name ?? null;
    }

    // Snapshot the wholesale weighted-average cost AT THIS MOMENT so the
    // historical COGS stays accurate even after future deliveries roll the
    // running average forward. (StatisticsService.pnl prefers this per-sale
    // snapshot over the live `Settings.avgCostPerLiter` for older sales.)
    // Benzin ERP: the product, the tank and the cost basis come from the NOZZLE
    // the fuel left through (Settings fallback for an unconfigured nozzle).
    const fuelCtx = await this.fuel.contextForColumn(opts.columnId);
    const costPerLiter = fuelCtx.costPerLiter;

    const sale = await this.repo.save(
      this.repo.create({
        columnId: opts.columnId,
        columnNumber: opts.columnNumber ?? 0,
        fuelTypeId: fuelCtx.fuelTypeId,
        fuelTypeSyncId: fuelCtx.fuelTypeSyncId,
        fuelCode: fuelCtx.fuelCode,
        fuelName: fuelCtx.fuelName,
        tankId: fuelCtx.tankId,
        tankSyncId: fuelCtx.tankSyncId,
        shiftId: opts.shiftId,
        operatorId: opts.operatorId,
        operatorName: opts.operatorName ?? null,
        clientId: opts.clientId,
        clientName,
        vehiclePlate: opts.vehiclePlate,
        paymentMethod,
        payments,
        liters: opts.liters,
        amount: opts.amount,
        pricePerLiter: opts.pricePerLiter,
        costPerLiter,
        soldAt: new Date(),
        reason: opts.reason,
        lifetimeCounterL: opts.lifetimeCounterL ?? null,
      }),
    );

    if (opts.shiftId) {
      await this.shifts.incrementTotals(opts.shiftId, opts.liters, opts.amount);
    }
    const newTank = await this.fuel.adjustTank(fuelCtx.tankId, -opts.liters);
    this.fuel.emitTank(fuelCtx.tankId, newTank);

    // Cross-record corporate fills into the refuels ledger so the /refuels
    // page (and the client's debt balance) stays in sync. We do this after
    // the sale + tank adjustment land, because RefuelsService.createFromSale
    // intentionally skips its own tank deduction. Failures here must NOT
    // roll back the sale — the sale is the source of truth — so we log and
    // swallow.
    if (opts.clientId && clientName) {
      try {
        await this.refuels.createFromSale({
          saleId: sale.id,
          saleSyncId: sale.syncId,
          clientId: opts.clientId,
          clientName,
          vehiclePlate: opts.vehiclePlate?.trim() || null,
          liters: opts.liters,
          amount: opts.amount,
          pricePerLiter: opts.pricePerLiter,
          fuelCode: sale.fuelCode,
          fuelName: sale.fuelName,
          paymentStatus: opts.paymentMethod === 'debt' ? 'debt' : 'paid',
          // The SALE's summary label, not opts — a split lands as 'mixed'.
          paymentMethod: sale.paymentMethod,
          operatorId: opts.operatorId,
          operatorName: opts.operatorName,
        });
      } catch (e: any) {
        this.log.error(`Failed to create linked refuel for sale ${sale.id}: ${e.message}`);
      }
    }

    return sale;
  }

  private buildWhere(opts: {
    from?: Date;
    to?: Date;
    /** Owner history floor (StationPolicyService) — the callers resolve it once
     *  and pass it in, with `from` already clamped to it. */
    floor?: Date | null;
    shiftId?: string;
    columnId?: string;
    operatorId?: string;
    clientId?: string;
    paymentMethod?: PaymentMethod;
  }) {
    const where: any = { ...fillialWhere() };
    // Hide CEO-excluded sales from the adjusted books. Set on the BASE object so
    // it rides along every return path below (plain / exact-label / the
    // two-variant real-tender array) and therefore covers both callers — list()
    // and totalsByMethod()'s split fetch — from one line. No-op off-edge.
    if (this.exclusions.active) where.syncId = this.exclusions.notExcludedWhere();
    if (opts.from && opts.to) where.soldAt = Between(opts.from, opts.to);
    // The floor is a predicate of its OWN, not a tweak of the caller's range: a
    // request without a date range (a paged full listing, the fill dialog's
    // "last sale on this column") is floored too, so the backend never hands
    // out history the owner hid — whatever the query string says.
    else if (opts.floor) where.soldAt = MoreThanOrEqual(opts.floor);
    if (opts.shiftId) where.shiftId = opts.shiftId;
    if (opts.columnId) where.columnId = opts.columnId;
    if (opts.operatorId) where.operatorId = opts.operatorId;
    if (opts.clientId) where.clientId = opts.clientId;
    if (!opts.paymentMethod) return where;
    // 'mixed'/'debt' are exact labels; a REAL tender must also surface split
    // ('mixed') sales that contain a line with that method — e.g. a
    // 10 000 card + 4 000 cash sale shows under both the card AND cash filter.
    const pm = opts.paymentMethod;
    if (pm === 'mixed' || pm === 'debt') return { ...where, paymentMethod: pm };
    return [
      { ...where, paymentMethod: pm },
      {
        ...where,
        paymentMethod: 'mixed' as PaymentMethod,
        payments: Raw((col) => paymentsHasMethod(col), { pm }),
      },
    ];
  }

  async list(opts: {
    from?: Date;
    to?: Date;
    /** Owner history floor — resolved here, never taken from the caller. */
    floor?: Date | null;
    shiftId?: string;
    columnId?: string;
    operatorId?: string;
    clientId?: string;
    paymentMethod?: PaymentMethod;
    page?: number;
    limit?: number;
    /** Operator-scope: when set (a non-privileged operator), the listing is
     *  FORCED to the current open shift AND this operator's own sales — any
     *  client-supplied shift/operator/date filters are overridden. No open
     *  shift → empty (they have nothing to see yet). */
    forOperatorId?: string;
  }) {
    const page = opts.page ?? 1;
    const limit = Math.min(opts.limit ?? 50, 500);

    // Owner history window: never list past the station policy floor — with or
    // without a date range (see buildWhere). No-op without a policy / on the cloud.
    const floor = await this.policy.historyFloor();
    opts = { ...opts, floor, from: clampToFloor(opts.from, floor) };
    let scoped = opts;
    if (opts.forOperatorId) {
      const openShiftId = await this.shifts.getCurrentOpenShiftId();
      if (!openShiftId) return { items: [], total: 0, page, limit };
      scoped = { ...opts, shiftId: openShiftId, operatorId: opts.forOperatorId };
    }
    const where = this.buildWhere(scoped);

    const [items, total] = await this.repo.findAndCount({
      where,
      order: { soldAt: 'DESC' },
      skip: (page - 1) * limit,
      take: limit,
    });
    // A row whose own 902 read was refused stores NULL; the list carries a
    // derived figure next to it when the measured neighbours prove one
    // (sales902.ts) — display only, never written back. Station only: on the
    // multi-tenant cloud the local ids are the INGEST order, which a retried
    // push can shuffle, so the chain is not provable there ("—" instead).
    const derived = this.tdb.multiTenant
      ? new Map<string, number>()
      : await derive902ForItems(items, chainStoreFor(this.repo), await this.trkTrustedAfterId());
    return {
      items: items.map((s) => ({ ...s, derived902: derived.get(String(s.id)) ?? null })),
      total,
      page,
      limit,
    };
  }

  /** The highest sale id written BEFORE this database first ran code where every gap row
   *  is booked 'lost' (1.0.49): a 'trk' row above it is a real pult sale, one at or below
   *  it may be a shift-handover / admin-sweep gap row (sales902.ts). Stored once per DB as
   *  a `sync_pull_cursor` row (existing table, no schema change) on the first call after
   *  the upgrade — a late first call only moves the boundary up, i.e. more "—", never a
   *  wrong figure. Single-DB only (the caller skips the cloud). */
  private trkTrustedAfter: number | null = null;
  private async trkTrustedAfterId(): Promise<number> {
    if (this.trkTrustedAfter != null) return this.trkTrustedAfter;
    const cursors = this.tdb.repoSync(PullCursor);
    let row = await cursors.findOne({ where: { entityName: GAP_ROWS_LOST_MARKER } });
    if (!row) {
      const max = await this.repo
        .createQueryBuilder('s')
        .withDeleted()
        .select('MAX(s.id)', 'maxId')
        .getRawOne<{ maxId: string | number | null }>();
      await cursors
        .insert({ entityName: GAP_ROWS_LOST_MARKER, lastUpdatedAt: new Date(), lastId: String(max?.maxId ?? 0) })
        .catch(() => undefined); // a concurrent first call won the insert — read its row below
      row = await cursors.findOne({ where: { entityName: GAP_ROWS_LOST_MARKER } });
    }
    this.trkTrustedAfter = Number(row?.lastId ?? Number.MAX_SAFE_INTEGER);
    return this.trkTrustedAfter;
  }

  /** Per-column litres summed for one shift. Used by the dashboard's pult-901
   *  cell as a fallback when no wire baseline was captured at shift open —
   *  the wire's true smena counter isn't exposed (see UZSG1 protokol notes),
   *  so this DB-side total stands in for it. Returns an empty map for a
   *  no-op / unknown shift. */
  async litersByColumnForShift(
    shiftId: string | null,
    operatorId?: string | null,
  ): Promise<Record<string, number>> {
    if (!shiftId) return {};
    const qb = this.repo
      .createQueryBuilder('s')
      .select('s.columnId', 'columnId')
      .addSelect('COALESCE(SUM(s.liters), 0)', 'liters')
      .where('s.deletedAt IS NULL')
      .andWhere('s.shiftId = :sh', { sh: shiftId });
    // Optional per-operator scope — used by the dashboard's "Smena (operator)"
    // counter so the running total restarts at 0 on every operator handover.
    if (operatorId) qb.andWhere('s.operatorId = :op', { op: operatorId });
    const rows = await qb
      .groupBy('s.columnId')
      .getRawMany<{ columnId: string; liters: string }>();
    const out: Record<string, number> = {};
    for (const r of rows) out[r.columnId] = Number(r.liters);
    return out;
  }

  /** Σ recorded sale AMOUNT (so'm) per column for a shift. Each sale row stores
   *  its own amount, locked at the price-per-litre in effect when that fill was
   *  recorded — so this total stays correct even if price/L changes mid-shift.
   *  NEVER recompute money as `liters × current price`. Empty map for no-op. */
  async amountByColumnForShift(shiftId: string | null): Promise<Record<string, number>> {
    if (!shiftId) return {};
    const rows = await this.repo
      .createQueryBuilder('s')
      .select('s.columnId', 'columnId')
      .addSelect('COALESCE(SUM(s.amount), 0)', 'amount')
      .where('s.deletedAt IS NULL')
      .andWhere('s.shiftId = :sh', { sh: shiftId })
      .groupBy('s.columnId')
      .getRawMany<{ columnId: string; amount: string }>();
    const out: Record<string, number> = {};
    for (const r of rows) out[r.columnId] = Number(r.amount);
    return out;
  }

  /** columnId → columnNumber from this shift's own sales (denormalized per row).
   *  Fallback for the reconcile per-column table when `fuel_columns` isn't
   *  populated in this DB — e.g. a cloud tenant DB, where columns are edge-local
   *  hardware config and never sync — so the table shows the real pump number
   *  instead of №0. MAX() so a real number wins over any 0-stamped system row. */
  async columnNumbersForShift(shiftId: string | null): Promise<Record<string, number>> {
    if (!shiftId) return {};
    const rows = await this.repo
      .createQueryBuilder('s')
      .select('s.columnId', 'columnId')
      .addSelect('MAX(s.columnNumber)', 'columnNumber')
      .where('s.deletedAt IS NULL')
      .andWhere('s.shiftId = :sh', { sh: shiftId })
      .groupBy('s.columnId')
      .getRawMany<{ columnId: string; columnNumber: string }>();
    const out: Record<string, number> = {};
    for (const r of rows) out[r.columnId] = Number(r.columnNumber);
    return out;
  }

  /** Total 'lost' litres recovered for a shift — fuel the wire counter saw but
   *  no normal sale captured (offline / pult fills found at Sbros). Surfaced in
   *  the shift-close & handover UI so the unaccounted volume stays visible and
   *  attributed to the shift that produced it. Soft-deleted rows excluded. */
  async lostLitersForShift(shiftId: string | null): Promise<number> {
    if (!shiftId) return 0;
    const row = await this.repo
      .createQueryBuilder('s')
      .select('COALESCE(SUM(s.liters), 0)', 'liters')
      .where('s.deletedAt IS NULL')
      .andWhere('s.shiftId = :sh', { sh: shiftId })
      .andWhere("s.reason = 'lost'")
      .getRawOne<{ liters: string }>();
    return Number(row?.liters ?? 0);
  }

  /** Server-side aggregation (matches the same filter as list()) */
  async totals(opts: {
    from?: Date;
    to?: Date;
    /** Owner history floor — resolved here, never taken from the caller. */
    floor?: Date | null;
    shiftId?: string;
    columnId?: string;
    operatorId?: string;
    clientId?: string;
    paymentMethod?: PaymentMethod;
    /** Same operator-scope as list(): force to the open shift + this operator. */
    forOperatorId?: string;
  }) {
    // Real-tender filter (payme/card/…): the KPI must show that tender's EXACT
    // money — split ('mixed') sales apportioned per payment line — so it agrees
    // with the tender chip and the CEO panel. Summing the FULL amount of every
    // mixed sale that merely CONTAINS this tender over-counts the sale's OTHER
    // tenders (a payme+card sale added its whole card part to the payme total).
    // totalsByMethod already computes the exact per-tender slice under the same
    // filters + operator scope (it ignores paymentMethod), so delegate to it and
    // pick this tender's slice. 'mixed'/'debt' keep whole-transaction semantics
    // (the aggregate below), and the unfiltered total is unchanged.
    // Owner history window — same floor as list() so the KPI cards agree with
    // the table. Idempotent, so the delegation below may resolve it again.
    const floor = await this.policy.historyFloor();
    opts = { ...opts, floor, from: clampToFloor(opts.from, floor) };
    const filterPm = opts.paymentMethod;
    if (filterPm && filterPm !== 'mixed' && filterPm !== 'debt') {
      const byMethod = await this.totalsByMethod(opts);
      const slice = byMethod[filterPm] ?? { liters: 0, amount: 0, count: 0 };
      // A real tender is never 'debt', so debtAmount is 0 under this filter.
      return { liters: slice.liters, amount: slice.amount, debtAmount: 0, count: slice.count };
    }

    // Operator-scope: restrict the aggregate to the current open shift + own
    // sales (overriding any client filters). No open shift → zeros.
    if (opts.forOperatorId) {
      const openShiftId = await this.shifts.getCurrentOpenShiftId();
      if (!openShiftId) return { liters: 0, amount: 0, debtAmount: 0, count: 0 };
      opts = { ...opts, shiftId: openShiftId, operatorId: opts.forOperatorId };
    }
    const qb = this.repo
      .createQueryBuilder('s')
      .select('COALESCE(SUM(s.liters), 0)', 'liters')
      .addSelect('COALESCE(SUM(s.amount), 0)', 'amount')
      .addSelect(
        "COALESCE(SUM(CASE WHEN s.paymentMethod = 'debt' THEN s.amount ELSE 0 END), 0)",
        'debtAmount',
      )
      .addSelect('COUNT(*)', 'count')
      .where('s.deletedAt IS NULL');
    scopeFillial(qb, 's');
    this.exclusions.applyToQb(qb, 's');
    if (opts.from && opts.to) qb.andWhere('s.soldAt BETWEEN :f AND :t', { f: opts.from, t: opts.to });
    else if (floor) qb.andWhere('s.soldAt >= :floor', { floor }); // owner floor, date-less request
    if (opts.shiftId) qb.andWhere('s.shiftId = :sh', { sh: opts.shiftId });
    if (opts.columnId) qb.andWhere('s.columnId = :c', { c: opts.columnId });
    if (opts.operatorId) qb.andWhere('s.operatorId = :o', { o: opts.operatorId });
    if (opts.clientId) qb.andWhere('s.clientId = :cl', { cl: opts.clientId });
    // Only 'mixed'/'debt' can reach here — real tenders returned above with
    // their distributed slice. Both are exact labels, matched whole.
    if (opts.paymentMethod) {
      qb.andWhere('s.paymentMethod = :pm', { pm: opts.paymentMethod });
    }
    const r = await qb.getRawOne<{
      liters: string;
      amount: string;
      debtAmount: string;
      count: string;
    }>();
    return {
      liters: Number(r?.liters ?? 0),
      amount: Number(r?.amount ?? 0),
      debtAmount: Number(r?.debtAmount ?? 0),
      count: Number(r?.count ?? 0),
    };
  }

  /** Per-tender breakdown for the Sales page's tender chips. Honors the same
   *  filters as list()/totals() EXCEPT `paymentMethod` — the chips must keep
   *  showing every tender's slice while one of them is the active filter.
   *
   *  Split ('mixed') sales are distributed EXACTLY, never double-counted:
   *  each payment line's amount goes to its own tender, and the sale's litres
   *  are apportioned by the line's amount share (equal split for a zero-amount
   *  sale) — so the chips' amounts/litres sum to the unfiltered totals.
   *  `count` counts a split sale once under EVERY tender it involved.
   *  Unattributed sales (null method — pult/wire-gap rows) are excluded. */
  async totalsByMethod(opts: {
    from?: Date;
    to?: Date;
    /** Owner history floor — resolved here, never taken from the caller. */
    floor?: Date | null;
    shiftId?: string;
    columnId?: string;
    operatorId?: string;
    clientId?: string;
    forOperatorId?: string;
  }) {
    const zero = () => ({ liters: 0, amount: 0, count: 0 });
    const out: Record<string, { liters: number; amount: number; count: number }> = {
      cash: zero(), card: zero(), click: zero(), payme: zero(), oson: zero(),
      humo: zero(), transfer: zero(), debt: zero(),
    };

    // Owner history window — same floor as list()/totals().
    const floor = await this.policy.historyFloor();
    opts = { ...opts, floor, from: clampToFloor(opts.from, floor) };
    // Same operator-scope as list()/totals(): force to the open shift + own sales.
    if (opts.forOperatorId) {
      const openShiftId = await this.shifts.getCurrentOpenShiftId();
      if (!openShiftId) return out;
      opts = { ...opts, shiftId: openShiftId, operatorId: opts.forOperatorId };
    }

    const qb = this.repo
      .createQueryBuilder('s')
      .select('s.paymentMethod', 'method')
      .addSelect('COALESCE(SUM(s.liters), 0)', 'liters')
      .addSelect('COALESCE(SUM(s.amount), 0)', 'amount')
      .addSelect('COUNT(*)', 'count')
      .where('s.deletedAt IS NULL');
    scopeFillial(qb, 's');
    this.exclusions.applyToQb(qb, 's');
    if (opts.from && opts.to) qb.andWhere('s.soldAt BETWEEN :f AND :t', { f: opts.from, t: opts.to });
    else if (floor) qb.andWhere('s.soldAt >= :floor', { floor }); // owner floor, date-less request
    if (opts.shiftId) qb.andWhere('s.shiftId = :sh', { sh: opts.shiftId });
    if (opts.columnId) qb.andWhere('s.columnId = :c', { c: opts.columnId });
    if (opts.operatorId) qb.andWhere('s.operatorId = :o', { o: opts.operatorId });
    if (opts.clientId) qb.andWhere('s.clientId = :cl', { cl: opts.clientId });
    const grouped = await qb
      .groupBy('s.paymentMethod')
      .getRawMany<{ method: string | null; liters: string; amount: string; count: string }>();
    for (const g of grouped) {
      const b = g.method && out[g.method];
      if (!b) continue; // 'mixed' handled below; null = unattributed
      b.liters += Number(g.liters);
      b.amount += Number(g.amount);
      b.count += Number(g.count);
    }

    // Split sales: few per range — fetch their lines and distribute exactly.
    // buildWhere('mixed') reuses every filter above (exact-label branch).
    const mixed = await this.repo.find({
      where: this.buildWhere({ ...opts, paymentMethod: 'mixed' }),
      select: ['payments', 'liters', 'amount'],
    });
    for (const s of mixed) {
      const lines = (Array.isArray(s.payments) ? s.payments : []).filter(
        (l) => l && out[l.method],
      );
      if (!lines.length) continue;
      const saleAmount = Number(s.amount) || 0;
      const saleLiters = Number(s.liters) || 0;
      for (const l of lines) {
        const amt = Number(l.amount) || 0;
        const share = saleAmount > 0 ? amt / saleAmount : 1 / lines.length;
        out[l.method].amount += amt;
        out[l.method].liters += saleLiters * share;
        out[l.method].count += 1;
      }
    }

    for (const b of Object.values(out)) b.liters = Math.round(b.liters * 1000) / 1000;
    return out;
  }
}
