import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { EntityManager, ILike } from 'typeorm';
import { ClientPayment, ClientVehicle, CorporateClient } from './client.entity';
import { ClientRefuel } from '../refuels/refuel.entity';
import { TenantDb } from '../../common/tenant/tenant-db';
import {
  CreateClientDto,
  CreatePaymentDto,
  CreateVehicleDto,
  UpdateClientDto,
  UpdateVehicleDto,
} from './dto/client.dto';
import { fillialWhere, scopeFillial } from '../fillials/fillial-context';
import { UsersService } from '../users/users.service';
import { SaleExclusionsService } from '../sale-exclusions/sale-exclusions.service';
import { PaginationDto } from '../../common/dto/pagination.dto';
import { isSqlite } from '../../common/config/db-type';

@Injectable()
export class ClientsService {
  constructor(
    private readonly tdb: TenantDb,
    private readonly users: UsersService,
    private readonly exclusions: SaleExclusionsService,
  ) {}

  private get repo() {
    return this.tdb.repoSync(CorporateClient);
  }
  private get veh() {
    return this.tdb.repoSync(ClientVehicle);
  }
  private get pay() {
    return this.tdb.repoSync(ClientPayment);
  }

  async list(page: PaginationDto) {
    const fw = fillialWhere();
    const where = page.q
      ? [{ ...fw, name: ILike(`%${page.q}%`) }, { ...fw, inn: ILike(`%${page.q}%`) }]
      : { ...fw };
    const [items, total] = await this.repo.findAndCount({
      where: where as any,
      order: { name: 'ASC' },
      skip: (page.page - 1) * page.limit,
      take: page.limit,
    });
    return { items, total, page: page.page, limit: page.limit };
  }

  get(id: string) {
    return this.repo.findOne({ where: { ...fillialWhere(), id } });
  }

  /** Σ litres ever filled for this client (any tender) — display-only turnover
   *  for the detail page, computed on demand. Deliberately NOT a stored column:
   *  nothing to drift, nothing to sync. */
  async totalLiters(clientId: string): Promise<number> {
    const qb = this.tdb
      .repoSync(ClientRefuel)
      .createQueryBuilder('r')
      .select('COALESCE(SUM(r.liters), 0)', 'liters')
      .where('r.clientId = :clientId', { clientId })
      .andWhere('r.deletedAt IS NULL');
    scopeFillial(qb, 'r');
    this.exclusions.applyToRefuelQb(qb, 'r');
    const row = await qb.getRawOne<{ liters: string }>();
    return Number(row?.liters ?? 0);
  }

  async create(dto: CreateClientDto) {
    return this.repo.save(this.repo.create(dto));
  }

  /**
   * ADOPT a corporate client the CEO panel inserted/edited remotely (`pending =
   * true`, `source = 'ceo'`) that the edge pulled down (PULL_WHERE {pending:true}).
   * The panel owns the master fields; this station is the ledger's only writer, so
   * adoption just clears the pending flag and re-saves — which fires the outbox so
   * the adopted row pushes back edge→cloud and the cloud row drops out of the pull.
   * Heal-then-save (like update/touchForSync): recompute the derived totals and
   * re-read first, so the snapshot never carries stale balances (a fresh client
   * has no children → 0; a re-pending edit keeps its edge-derived totals, which
   * PRESERVE_ON_PULL kept intact through the pull).
   */
  async adoptPending(row: CorporateClient): Promise<'adopted' | 'skipped'> {
    if (!row.pending) return 'skipped';
    await this.recomputeBalances(String(row.id));
    const fresh = (await this.repo.findOne({ where: { id: row.id } })) ?? row;
    fresh.pending = false;
    await this.repo.save(fresh);
    return 'adopted';
  }

  async update(id: string, dto: UpdateClientDto) {
    const c = await this.get(id);
    if (!c) throw new NotFoundException();
    // Heal-then-save. The sync outbox snapshots the entity AT save() time, so
    // the derived totals must be recomputed (and the row RE-READ) before the
    // save — saving the stale in-memory copy would push stale totals to the
    // cloud and overwrite any manual fix there. This ordering also makes a
    // plain "open → Saqlash" edit on the station the operator's one-tap fix
    // for a client whose totals predate the debt-only rule.
    await this.recomputeBalances(id);
    const fresh = (await this.get(id)) ?? c;
    Object.assign(fresh, dto);
    // Force a real UPDATE even when the operator changed nothing. TypeORM's
    // save() skips the statement entirely when no column differs — no UPDATE
    // means no afterUpdate, which means no sync outbox row. That matters here
    // because re-saving an untouched client is exactly how a row that predates
    // sync gets published to the cloud (the outbox only records writes as they
    // happen, so old rows have no event of their own).
    fresh.updatedAt = new Date();
    return this.repo.save(fresh);
  }
  async remove(id: string) {
    const c = await this.get(id);
    if (!c) throw new NotFoundException();
    await this.repo.softRemove(c);
    return { ok: true };
  }

  // vehicles
  vehicles(clientId: string) {
    return this.veh.find({ where: { ...fillialWhere(), clientId } });
  }
  async addVehicle(clientId: string, dto: CreateVehicleDto) {
    // Resolve the parent client through the branch-scoped getter so a vehicle
    // can't be attached to another branch's client by guessing its id (IDOR).
    const client = await this.get(clientId);
    if (!client) throw new NotFoundException();
    // Normalize the plate: trim, collapse internal whitespace, upper-case. Without
    // this, visually-identical inputs ("01A123BC" vs "01A123BC ") slipped past the
    // duplicate check AND the unique index and created a SILENT duplicate — no
    // error, no toast (the reported bug).
    const plate = String(dto.plate ?? '').trim().replace(/\s+/g, ' ').toUpperCase();
    if (!plate) throw new BadRequestException('plate_required');
    // Check WITH soft-deleted rows and GLOBALLY (not fillial-scoped): the unique
    // index `uq_veh_plate` is global and counts soft-deleted rows, so the old
    // fillial-scoped, non-deleted check missed those cases and the INSERT then
    // failed with a cryptic 500 instead of a clear "plate exists" (no useful
    // toast). A snake_case code the frontend localizes via translateErrorCode.
    const existing = await this.veh.findOne({ where: { plate }, withDeleted: true });
    const syncId = (client as any).syncId ?? null;
    if (existing && !existing.deletedAt) throw new BadRequestException('plate_exists');

    // Publish the parent client FIRST — before EITHER write path below. Ingest
    // resolves the vehicle→client link by `clientSyncId`, and a link it cannot
    // resolve is a hard rejection, which the push worker marks `failed`
    // permanently — losing the vehicle in the cloud for good. A client created
    // before sync was switched on has no outbox event of its own, so a vehicle
    // added to it today would reach a cloud that has never heard of the client.
    // Touching it here gives it a lower outbox id, so it is pushed ahead of the
    // vehicle in the same drain (see the createdAt+id ordering in
    // SyncPushService.drain). Harmless when the client is already up there —
    // ingest upserts by syncId.
    await this.touchForSync(client);

    if (existing && existing.deletedAt) {
      // Re-adding a previously-deleted plate: recover the row (a fresh INSERT would
      // hit the global unique index and 500) and reassign it to this client.
      Object.assign(existing, {
        clientId,
        clientSyncId: syncId,
        model: dto.model ?? null,
        driverName: dto.driverName ?? null,
      });
      return this.veh.recover(existing);
    }
    // Carry the parent client's syncId so the cloud can resolve the vehicle→client
    // link on ingest (the bigint clientId is per-DB — see SyncIngestService).
    return this.veh.save(
      this.veh.create({ clientId, clientSyncId: syncId, ...dto, plate }),
    );
  }

  /**
   * Re-save a client purely to emit its sync outbox row.
   *
   * `updatedAt` is bumped deliberately: TypeORM's save() issues no UPDATE at all
   * when no column differs, and no UPDATE means no afterUpdate — so an untouched
   * row would produce no outbox event and never reach the cloud.
   *
   * Heal-then-save, same as update(): recompute the derived totals and re-read
   * the row first, so the outbox snapshot never carries stale balances.
   */
  private async touchForSync(client: CorporateClient): Promise<void> {
    await this.recomputeBalances(String(client.id));
    const fresh = (await this.repo.findOne({ where: { id: client.id } })) ?? client;
    fresh.updatedAt = new Date();
    await this.repo.save(fresh);
  }

  /**
   * Edit a vehicle in place. Also the way a vehicle that predates sync reaches
   * the cloud: the outbox only records writes as they happen, so an untouched
   * legacy row has no event of its own — saving it here creates one.
   */
  async updateVehicle(id: string, dto: UpdateVehicleDto) {
    const v = await this.veh.findOne({ where: { ...fillialWhere(), id } });
    if (!v) throw new NotFoundException();

    if (dto.plate !== undefined) {
      // Same normalization as addVehicle — otherwise an edit could reintroduce
      // exactly the whitespace-variant duplicate that normalization prevents.
      const plate = String(dto.plate ?? '').trim().replace(/\s+/g, ' ').toUpperCase();
      if (!plate) throw new BadRequestException('plate_required');
      if (plate !== v.plate) {
        // GLOBAL + withDeleted, matching addVehicle: `uq_veh_plate` is a global
        // unique index that counts soft-deleted rows, so a fillial-scoped or
        // not-deleted check would miss a clash and the save would fail with a
        // cryptic 500 instead of this readable code.
        const clash = await this.veh.findOne({ where: { plate }, withDeleted: true });
        if (clash) throw new BadRequestException('plate_exists');
        v.plate = plate;
      }
    }
    // Cleared fields come back from the form as '' — store NULL so the table
    // renders its '—' placeholder instead of an empty cell.
    if (dto.model !== undefined) v.model = dto.model.trim() || null;
    if (dto.driverName !== undefined) v.driverName = dto.driverName.trim() || null;

    // Parent first, for the same reason as addVehicle — see touchForSync.
    const client = await this.get(String(v.clientId));
    if (client) {
      await this.touchForSync(client);
      // Legacy vehicles predate this column and carry NULL, which makes ingest
      // fall back to the edge's raw bigint clientId — an id from a foreign id
      // space that would attach the vehicle to the WRONG cloud client.
      v.clientSyncId = (client as any).syncId ?? v.clientSyncId ?? null;
    }

    v.updatedAt = new Date(); // publish even a no-op edit (see update())
    return this.veh.save(v);
  }
  async removeVehicle(id: string) {
    const v = await this.veh.findOne({ where: { ...fillialWhere(), id } });
    if (!v) throw new NotFoundException();
    await this.veh.softRemove(v);
    return { ok: true };
  }

  // payments
  payments(clientId: string) {
    return this.pay.find({ where: { ...fillialWhere(), clientId }, order: { paidAt: 'DESC' }, take: 200 });
  }

  async addPayment(clientId: string, dto: CreatePaymentDto, userId: string, mgr?: EntityManager) {
    const c = await this.get(clientId);
    if (!c) throw new NotFoundException();
    const u = await this.users.findById(userId);
    const payRepo = mgr ? mgr.getRepository(ClientPayment) : this.pay;
    const p = await payRepo.save(payRepo.create({
      clientId,
      amount: dto.amount,
      method: dto.method ?? 'cash',
      paidAt: new Date(),
      recordedById: userId,
      recordedByName: u?.fullName ?? 'unknown',
      note: dto.note ?? null,
    }));
    await this.recomputeBalances(clientId, mgr);
    return p;
  }

  /** Called by Refuels service when a debt refuel is created/paid. Pass `mgr` to
   *  run inside a caller's transaction so charge + recompute are atomic with the
   *  refuel insert. */

  /** Drop the settlement payments that were minted FOR one refuel row — the
   *  `markPaid` entry (`refuel <id> paid`) and the auto-payment a manually
   *  created 'paid' refuel writes (`refuel <id>`). Called when that refuel is
   *  detached from its sale (the operator re-pointed the sale at another client,
   *  or cleared it): without this the charge is reversed but the payment stays,
   *  and the old client's balance drifts NEGATIVE by the refuel amount. The note
   *  is matched exactly — never a LIKE prefix, which would also hit `refuel 12`
   *  when removing `refuel 1`. */
  async dropRefuelPayments(clientId: string, refuelId: string, mgr?: EntityManager) {
    const payRepo = mgr ? mgr.getRepository(ClientPayment) : this.pay;
    const rows = await payRepo.find({
      where: [
        { ...fillialWhere(), clientId, note: `refuel ${refuelId}` },
        { ...fillialWhere(), clientId, note: `refuel ${refuelId} paid` },
      ] as any,
    });
    if (!rows.length) return 0;
    await payRepo.softRemove(rows);
    await this.recomputeBalances(clientId, mgr);
    return rows.length;
  }

  async recomputeBalances(clientId: string, mgr?: EntityManager) {
    // DERIVED, not counted: all three totals recompute from the rows in ONE
    // atomic UPDATE on every balance-touching write, so the stored numbers can
    // never drift — a row that HAS drifted (the pre-rule inflation) heals on
    // its next touch. Three INDEPENDENT meanings (2026-08-01):
    //   • totalCharged («Hisoblangan») — EVERY corporate fill, any tender: the
    //     client's turnover, display-only.
    //   • totalPaid («To'langan») — real payment rows only (transfers,
    //     markPaid, manual 'paid' entries). A pump-settled fill mints NO
    //     payment — To'lovlar stays reserved for real corporate transfers.
    //   • balanceDebt («Qarzdor») — debt-basis minus payments. The basis is
    //     'debt' fills PLUS fills settled via a payment (that payment sits in
    //     totalPaid, so its fill must stay in the basis or settling would
    //     drive the balance negative). A card/cash fill never enters it —
    //     that was the inflation bug.
    //   NB: balanceDebt ≠ totalCharged − totalPaid BY DESIGN — the turnover
    //   column is informational, only the debt basis carries money meaning.
    // Expressions are REPEATED rather than referencing the freshly assigned
    // columns: MySQL applies SET left-to-right but SQLite reads the ORIGINAL
    // values, so deriving one column from another would differ per driver.
    const note = isSqlite ? `'refuel ' || r.id` : `CONCAT('refuel ', r.id)`;
    const notePaid = isSqlite ? `'refuel ' || r.id || ' paid'` : `CONCAT('refuel ', r.id, ' paid')`;
    const chargedAll = `(
      SELECT COALESCE(SUM(r.amount), 0) FROM client_refuels r
       WHERE r.clientId = corporate_clients.id AND r.deletedAt IS NULL)`;
    const debtBasis = `(
      SELECT COALESCE(SUM(r.amount), 0) FROM client_refuels r
       WHERE r.clientId = corporate_clients.id AND r.deletedAt IS NULL
         AND (r.paymentStatus = 'debt' OR EXISTS (
               SELECT 1 FROM client_payments sp
                WHERE sp.clientId = r.clientId AND sp.deletedAt IS NULL
                  AND (sp.note = ${note} OR sp.note = ${notePaid}))))`;
    const paid = `(
      SELECT COALESCE(SUM(p.amount), 0) FROM client_payments p
       WHERE p.clientId = corporate_clients.id AND p.deletedAt IS NULL)`;
    await (mgr ?? this.repo.manager).query(
      `UPDATE corporate_clients
          SET totalCharged = ${chargedAll},
              totalPaid = ${paid},
              balanceDebt = ROUND(${debtBasis} - ${paid}, 2)
        WHERE id = ?`,
      [clientId],
    );
  }

  /** Aggregate stats for the corporate clients dashboard */
  async statistics() {
    const totalsQb = this.repo
      .createQueryBuilder('c')
      .select('COALESCE(SUM(c.totalCharged),0)', 'charged')
      .addSelect('COALESCE(SUM(c.totalPaid),0)', 'paid')
      .addSelect('COALESCE(SUM(c.balanceDebt),0)', 'debt')
      .addSelect('COUNT(*)', 'count')
      .where('c.deletedAt IS NULL');
    scopeFillial(totalsQb, 'c');
    const totals = await totalsQb.getRawOne<{ charged: string; paid: string; debt: string; count: string }>();
    // Widen the fetch (5→50) so re-topping after the exclusion subtraction below
    // can't miss the true top-5 when a big-debt client is fully excluded. Off-edge
    // the subtraction is 0 and the extra rows are just sliced away — same result.
    const top = await this.repo.find({
      where: { ...fillialWhere() },
      order: { balanceDebt: 'DESC' },
      take: 50,
    }); // soft-delete is excluded by default
    // Subtract the CEO-excluded refuels: the scope-wide sums off the AGGREGATE, and
    // each client's own off its balance. `recomputeBalances` (the stored value) is
    // deliberately never made exclusion-aware — we adjust at the display boundary,
    // exactly like adjustShiftTotals. No-op (0) off-edge / flag-off.
    const ex = await this.exclusions.excludedRefuelTotals();
    const adjustedTop = await this.exclusions.adjustClientBalances(top);
    return {
      totals: {
        charged: +(Number(totals?.charged ?? 0) - ex.charged).toFixed(2),
        paid: Number(totals?.paid ?? 0),
        debt: +(Number(totals?.debt ?? 0) - ex.debt).toFixed(2),
        count: Number(totals?.count ?? 0),
      },
      topDebtors: adjustedTop
        .map((c) => ({ id: c.id, name: c.name, balanceDebt: Number(c.balanceDebt) }))
        .sort((a, b) => b.balanceDebt - a.balanceDebt)
        .slice(0, 5),
    };
  }
}
