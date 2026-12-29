import { BadRequestException, Injectable, NotFoundException, forwardRef, Inject } from '@nestjs/common';
import { Between } from 'typeorm';
import { ClientRefuel } from './refuel.entity';
import { TenantDb } from '../../common/tenant/tenant-db';
import { fillialWhere, scopeFillial } from '../fillials/fillial-context';
import { ClientsService } from '../clients/clients.service';
import { UsersService } from '../users/users.service';
import { SettingsService } from '../settings/settings.service';
import { SaleExclusionsService } from '../sale-exclusions/sale-exclusions.service';
import { FuelService } from '../fuel/fuel.service';

/** Tender stored on a SETTLED refuel row; 'debt' (not a tender) maps to null. */
type RefuelMethod = 'cash' | 'card' | 'click' | 'payme' | 'oson' | 'humo' | 'transfer' | 'mixed';
const settledMethod = (m: string | null | undefined): RefuelMethod | null =>
  m && m !== 'debt' ? (m as RefuelMethod) : null;

interface CreateRefuelInput {
  clientId: string;
  vehiclePlate: string;
  liters?: number;
  amount?: number;
  pricePerLiter?: number;
  /** Benzin ERP: tank to deduct (required once the station has tanks). */
  tankId?: string;
  paymentStatus: 'paid' | 'debt';
  /** Settlement tender for a 'paid' refuel (defaults to 'transfer', the historic value). */
  method?: 'cash' | 'card' | 'click' | 'payme' | 'oson' | 'humo' | 'transfer';
  filledAt?: Date;
  note?: string;
}

@Injectable()
export class RefuelsService {
  constructor(
    private readonly tdb: TenantDb,
    private readonly clients: ClientsService,
    private readonly users: UsersService,
    @Inject(forwardRef(() => SettingsService))
    private readonly settings: SettingsService,
    private readonly exclusions: SaleExclusionsService,
    @Inject(forwardRef(() => FuelService))
    private readonly fuel: FuelService,
  ) {}

  private get repo() {
    return this.tdb.repoSync(ClientRefuel);
  }

  async list(opts: {
    clientId?: string;
    from?: Date;
    to?: Date;
    status?: string;
    page?: number;
    limit?: number;
  }) {
    const page = Math.max(1, opts.page ?? 1);
    const limit = Math.min(Math.max(1, opts.limit ?? 50), 500);
    const where: any = { ...fillialWhere() };
    // Excluded corporate sales drop their fills from the /refuels list too, so the
    // rows stay in step with the exclusion-adjusted stat cards. No-op off-edge.
    if (this.exclusions.active) where.saleSyncId = this.exclusions.notExcludedRefuelWhere();
    if (opts.clientId) where.clientId = opts.clientId;
    if (opts.status) where.paymentStatus = opts.status;
    if (opts.from && opts.to) where.filledAt = Between(opts.from, opts.to);
    const [items, total] = await this.repo.findAndCount({
      where,
      order: { filledAt: 'DESC' },
      skip: (page - 1) * limit,
      take: limit,
    });
    return { items, total, page, limit };
  }

  /** Aggregate over the SAME filter set as list() — drives the stat cards on the
   *  /refuels page. `amount` is the full turnover (Hisoblangan); paid/debt split
   *  it by settlement status. Plain SUM/CASE, valid on both MySQL and SQLite. */
  async totals(opts: { clientId?: string; from?: Date; to?: Date; status?: string }) {
    const qb = this.repo
      .createQueryBuilder('r')
      .select('COALESCE(SUM(r.liters), 0)', 'liters')
      .addSelect('COALESCE(SUM(r.amount), 0)', 'amount')
      .addSelect(
        "COALESCE(SUM(CASE WHEN r.paymentStatus = 'paid' THEN r.amount ELSE 0 END), 0)",
        'paidAmount',
      )
      .addSelect(
        "COALESCE(SUM(CASE WHEN r.paymentStatus = 'debt' THEN r.amount ELSE 0 END), 0)",
        'debtAmount',
      )
      .addSelect('COUNT(*)', 'count')
      .where('r.deletedAt IS NULL');
    scopeFillial(qb, 'r');
    // Manager/edge view: excluded corporate sales drop out of the refuel cards too.
    this.exclusions.applyToRefuelQb(qb, 'r');
    if (opts.clientId) qb.andWhere('r.clientId = :cl', { cl: opts.clientId });
    if (opts.status) qb.andWhere('r.paymentStatus = :st', { st: opts.status });
    if (opts.from && opts.to) qb.andWhere('r.filledAt BETWEEN :f AND :t', { f: opts.from, t: opts.to });
    const r = await qb.getRawOne<{
      liters: string; amount: string; paidAmount: string; debtAmount: string; count: string;
    }>();
    return {
      liters: Number(r?.liters ?? 0),
      amount: Number(r?.amount ?? 0),
      paidAmount: Number(r?.paidAmount ?? 0),
      debtAmount: Number(r?.debtAmount ?? 0),
      count: Number(r?.count ?? 0),
    };
  }

  /** Benzin ERP: the tanks a manual refuel can be taken from — active, with a
   *  fuel type (the product and the price come from it). Empty on a station
   *  that still runs on the legacy single Settings tank. */
  async tankOptions() {
    return (await this.fuel.listTanks())
      .filter((x) => x.active && x.fuelCode)
      .map((x) => ({
        id: x.id,
        syncId: x.syncId,
        number: x.number,
        name: x.name,
        fuelCode: x.fuelCode,
        fuelName: x.fuelName,
        pricePerLiter: x.pricePerLiter,
        liters: x.liters,
      }));
  }

  async create(dto: CreateRefuelInput, userId: string) {
    const c = await this.clients.get(dto.clientId);
    if (!c) throw new NotFoundException('Client not found');

    // Benzin ERP: the fuel leaves ONE tank, and that tank's product sets the
    // price. With no tank given the legacy Settings tank / price apply — allowed
    // only while the station has no tanks, else the litres would leave no
    // product's stock. Coded messages → translated on the client (errors.*).
    const options = await this.tankOptions();
    const tank = dto.tankId != null && dto.tankId !== '' ? options.find((x) => String(x.id) === String(dto.tankId)) : null;
    if (dto.tankId != null && dto.tankId !== '' && !tank) throw new BadRequestException('tank_not_found');
    if (!tank && options.length > 0) throw new BadRequestException('refuel_tank_required');

    const set = await this.settings.get();
    const ppl = dto.pricePerLiter ?? Number(tank ? tank.pricePerLiter : set.pricePerLiter);
    if (ppl <= 0) throw new BadRequestException('Invalid price per liter');

    let liters = dto.liters ?? 0;
    let amount = dto.amount ?? 0;
    if (liters > 0 && amount === 0) amount = +(liters * ppl).toFixed(2);
    else if (amount > 0 && liters === 0) liters = +(amount / ppl).toFixed(3);
    else if (liters === 0 && amount === 0) throw new BadRequestException('Provide liters or amount');

    const u = await this.users.findById(userId);

    // All four writes (refuel row, corporate charge + balance recompute, optional
    // payment, tank decrement) run in ONE transaction. Previously they were
    // separate awaited writes, so a failure midway left the refuel + charge
    // committed but tank/balance inconsistent with no rollback. The sub-services
    // accept the transaction's EntityManager so every statement shares the tx.
    let levelAfter = 0;
    const saved = await this.tdb.dataSourceSync().transaction(async (mgr) => {
      const refuelRepo = mgr.getRepository(ClientRefuel);
      const r = await refuelRepo.save(
        refuelRepo.create({
          clientId: c.id,
          clientName: c.name,
          vehiclePlate: dto.vehiclePlate.toUpperCase(),
          filledAt: dto.filledAt ?? new Date(),
          liters,
          amount,
          pricePerLiter: ppl,
          fuelCode: tank?.fuelCode ?? null,
          fuelName: tank?.fuelName ?? null,
          tankId: tank?.id ?? null,
          tankSyncId: tank?.syncId ?? null,
          paymentStatus: dto.paymentStatus,
          paymentMethod: dto.paymentStatus === 'paid' ? (dto.method ?? 'transfer') : null,
          recordedById: userId,
          recordedByName: u?.fullName ?? 'unknown',
          note: dto.note ?? null,
        }),
      );

      // Totals are DERIVED from the rows (see recomputeBalances): a 'debt' row
      // charges the account; a 'paid' row is settled by the auto-payment below
      // (its note ties it to this refuel), so the pair nets to zero.
      if (dto.paymentStatus === 'paid') {
        await this.clients.addPayment(c.id, { amount, method: dto.method ?? 'transfer', note: `refuel ${r.id}` }, userId, mgr);
      } else {
        await this.clients.recomputeBalances(c.id, mgr);
      }
      levelAfter = await this.fuel.adjustTank(tank?.id ?? null, -liters, mgr);
      return r;
    });
    // After the commit: tell the dashboards the tank moved.
    this.fuel.emitTank(tank?.id ?? null, levelAfter);
    return saved;
  }

  /**
   * Create a refuel record from a column-driven sale, so corporate fills made
   * via the dashboard show up on the /refuels page (and properly charge the
   * client's account). The tank deduction is intentionally skipped — the
   * SalesService has already adjusted the tank for this sale.
   */
  async createFromSale(opts: {
    saleId: string;
    /** The sale's cross-DB syncId — the stable key a CEO exclusion matches on
     *  (the bigint saleId is per-DB and useless on the cloud). */
    saleSyncId?: string | null;
    clientId: string;
    clientName: string;
    vehiclePlate: string | null;
    liters: number;
    amount: number;
    pricePerLiter: number;
    /** Benzin ERP: the product sold (the sale's own snapshot). */
    fuelCode?: string | null;
    fuelName?: string | null;
    /** Maps the sale's paymentMethod to a refuel paymentStatus.
     *  - 'debt' → 'debt' (still owed)
     *  - anything else (cash/card/transfer) → 'paid' (settled at the pump) */
    paymentStatus: 'paid' | 'debt';
    /** The sale's summary tender ('mixed' for splits); ignored for 'debt' rows. */
    paymentMethod?: string | null;
    operatorId: string | null;
    operatorName: string | null;
    filledAt?: Date;
  }) {
    const r = await this.repo.save(this.repo.create({
      saleId: opts.saleId,
      saleSyncId: opts.saleSyncId ?? null,
      clientId: opts.clientId,
      clientName: opts.clientName,
      vehiclePlate: opts.vehiclePlate ? opts.vehiclePlate.trim().toUpperCase() : null,
      filledAt: opts.filledAt ?? new Date(),
      liters: opts.liters,
      amount: opts.amount,
      pricePerLiter: opts.pricePerLiter,
      fuelCode: opts.fuelCode ?? null,
      fuelName: opts.fuelName ?? null,
      paymentStatus: opts.paymentStatus,
      paymentMethod: opts.paymentStatus === 'paid' ? settledMethod(opts.paymentMethod) : null,
      // operatorId may be null in edge cases; the service expects a non-null
      // bigint, so fall back to the column operator's id when present.
      recordedById: opts.operatorId ?? '0',
      recordedByName: opts.operatorName ?? 'pump',
      note: null,
    }));

    // Totals are DERIVED from the rows in recomputeBalances — the row just
    // inserted lands in the turnover (Hisoblangan) either way, and in the
    // debt basis (Qarzdor) only when it is 'debt'. The To'lovlar ledger stays
    // untouched (reserved for real corporate transfers). (Before this rule,
    // EVERY corporate fill charged the balance with no matching payment, so a
    // card-paid fill inflated balanceDebt exactly like a debt.)
    await this.clients.recomputeBalances(opts.clientId);
    return r;
  }

  /** The refuel row minted for a corporate pump sale, if any. */
  private saleRefuel(saleId: string) {
    return this.repo.findOne({ where: { ...fillialWhere(), saleId } });
  }

  /** Keep the linked refuel's settlement flag — and, through the derived
   *  recompute, the client's balance — in step with a corrected sale payment
   *  method ('debt' → owed, any real tender → settled at the pump). */
  async syncSalePaymentStatus(saleId: string, paymentStatus: 'paid' | 'debt', method?: string | null) {
    const r = await this.saleRefuel(saleId);
    if (!r) return null;
    // Owed rows carry no tender; a paid row keeps its current one unless the
    // corrected sale supplies a (real) tender to mirror.
    const nextMethod = paymentStatus === 'debt' ? null : (settledMethod(method) ?? r.paymentMethod);
    const statusChanged = r.paymentStatus !== paymentStatus;
    if (!statusChanged && r.paymentMethod === nextMethod) return null;
    if (statusChanged && paymentStatus === 'debt') {
      // Back to owed: a row settled from the Refuels page carries a settlement
      // payment — drop it, or totalPaid would keep offsetting the re-exposed
      // charge and the client would read as paid while the refuel says owed.
      await this.clients.dropRefuelPayments(r.clientId, r.id);
    }
    r.paymentStatus = paymentStatus;
    r.paymentMethod = nextMethod;
    const saved = await this.repo.save(r);
    // Totals are DERIVED from the rows — recompute AFTER the new status lands.
    // debt→paid: the charge simply falls out (no payment minted, To'lovlar is
    // for real transfers only); paid→debt: it re-appears. No deltas to track,
    // so no double-count is possible regardless of the row's history. A pure
    // method change (card→payme, still paid) doesn't touch the balances.
    if (statusChanged) await this.clients.recomputeBalances(r.clientId);
    return saved;
  }

  /** Re-point the corporate ledger after the operator corrected a sale's CLIENT.
   *  Totals are DERIVED from the refuel/payment rows (recomputeBalances), so
   *  each move is just row mutations + a recompute per touched client:
   *    none → client : mint the refuel on the new client
   *    A → B         : drop A's row, mint B's
   *    client → none : drop the row
   *  Same client, different plate → refresh the row (status may flip too). */
  async applySaleClientChange(opts: {
    saleId: string;
    saleSyncId?: string | null;
    to: { clientId: string; clientName: string } | null;
    vehiclePlate: string | null;
    liters: number;
    amount: number;
    pricePerLiter: number;
    fuelCode?: string | null;
    fuelName?: string | null;
    paymentStatus: 'paid' | 'debt';
    /** The sale's summary tender ('mixed' for splits); null/'debt' → no tender. */
    paymentMethod?: string | null;
    operatorId: string | null;
    operatorName: string | null;
    filledAt?: Date;
  }) {
    const existing = await this.saleRefuel(opts.saleId);
    const plate = opts.vehiclePlate ? opts.vehiclePlate.trim().toUpperCase() : null;

    // Same client — nothing moves between clients, but the status snapshot may
    // flip (debt↔paid), so recompute the derived totals after the save.
    if (existing && opts.to && existing.clientId === opts.to.clientId) {
      existing.clientName = opts.to.clientName;
      existing.vehiclePlate = plate;
      existing.paymentStatus = opts.paymentStatus;
      existing.paymentMethod =
        opts.paymentStatus === 'paid' ? settledMethod(opts.paymentMethod) : null;
      const saved = await this.repo.save(existing);
      await this.clients.recomputeBalances(existing.clientId);
      return saved;
    }

    if (existing) {
      // Detach: drop the settlement payments minted FOR this row, soft-remove
      // it, then recompute — the derived totals fall out of the remaining rows,
      // no counter arithmetic to keep in step with.
      await this.clients.dropRefuelPayments(existing.clientId, existing.id);
      await this.repo.softRemove(existing);
      await this.clients.recomputeBalances(existing.clientId);
    }

    if (!opts.to) return null;
    return this.createFromSale({
      saleId: opts.saleId,
      saleSyncId: opts.saleSyncId,
      clientId: opts.to.clientId,
      clientName: opts.to.clientName,
      vehiclePlate: plate,
      liters: opts.liters,
      amount: opts.amount,
      pricePerLiter: opts.pricePerLiter,
      fuelCode: opts.fuelCode,
      fuelName: opts.fuelName,
      paymentStatus: opts.paymentStatus,
      paymentMethod: opts.paymentMethod,
      operatorId: opts.operatorId,
      operatorName: opts.operatorName,
      filledAt: opts.filledAt,
    });
  }

  async markPaid(
    id: string,
    userId: string,
    method?: 'cash' | 'card' | 'click' | 'payme' | 'oson' | 'humo' | 'transfer',
  ) {
    const r = await this.repo.findOne({ where: { ...fillialWhere(), id } });
    if (!r) throw new NotFoundException();
    if (r.paymentStatus === 'paid') return r;
    r.paymentStatus = 'paid';
    r.paymentMethod = method ?? 'transfer';
    await this.repo.save(r);
    await this.clients.addPayment(
      r.clientId,
      { amount: Number(r.amount), method: method ?? 'transfer', note: `refuel ${r.id} paid` },
      userId,
    );
    return r;
  }

  async platesForClient(clientId: string): Promise<{ plate: string }[]> {
  const qb = this.repo
    .createQueryBuilder('r')
    .select('DISTINCT r.vehiclePlate', 'plate')
    .where('r.clientId = :clientId', { clientId });
  scopeFillial(qb, 'r');
  const rows = await qb.orderBy('r.vehiclePlate', 'ASC').getRawMany();
  return rows;
}
}
