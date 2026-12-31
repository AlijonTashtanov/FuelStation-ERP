import { BadRequestException, forwardRef, Inject, Injectable, NotFoundException } from '@nestjs/common';
import type { EntityManager } from 'typeorm';
import { FuelType } from './fuel-type.entity';
import { Tank } from './tank.entity';
import { FuelColumn } from '../columns/column.entity';
import { PriceHistory } from '../settings/price-history.entity';
import { Shift } from '../shifts/shift.entity';
import { TenantDb } from '../../common/tenant/tenant-db';
import { fillialWhere } from '../fillials/fillial-context';
import { SettingsService, PriceActor } from '../settings/settings.service';
import { RealtimeGateway } from '../realtime/realtime.gateway';
import { ColumnsBusService } from '../columns/serial/columns-bus.service';
import { CreateFuelTypeDto, CreateTankDto, UpdateFuelTypeDto, UpdateTankDto } from './dto/fuel.dto';
import { standardLitersPerKg } from './standard-coefficient';

/** What a sale needs to know about the nozzle it came from. Every field is
 *  null/0 for a nozzle that has no fuel type / tank configured yet. */
export interface ColumnFuelContext {
  fuelTypeId: string | null;
  /** Cross-DB ids of the product / tank (stamped on the sale for the cloud). */
  fuelTypeSyncId: string | null;
  tankSyncId: string | null;
  fuelCode: string | null;
  fuelName: string | null;
  tankId: string | null;
  /** Retail price (so'm/L) this nozzle sells at. */
  pricePerLiter: number;
  /** Wholesale weighted-average cost of the fuel in the nozzle's tank. */
  costPerLiter: number;
}

/**
 * Multi-product core of Benzin ERP: fuel types (with their retail prices) and
 * storage tanks (with their ledger levels), plus the per-nozzle resolution the
 * pump bus and the sale path use.
 *
 * FALLBACK: a nozzle with no fuel type / tank falls back to the single
 * price / tank on Settings (the LPG edition's model). That keeps a half-
 * configured station working and money never books at 0; a fully configured
 * Benzin station never touches the Settings price or tank.
 */
@Injectable()
export class FuelService {
  constructor(
    private readonly tdb: TenantDb,
    @Inject(forwardRef(() => SettingsService))
    private readonly settings: SettingsService,
    private readonly realtime: RealtimeGateway,
    @Inject(forwardRef(() => ColumnsBusService))
    private readonly bus?: ColumnsBusService, // optional to avoid a cycle at boot
  ) {}

  private get types() {
    return this.tdb.repoSync(FuelType);
  }
  private get tanks() {
    return this.tdb.repoSync(Tank);
  }
  private get columns() {
    return this.tdb.repoSync(FuelColumn);
  }

  // ───────────────────────────────────────────────────────────────────────────
  // Fuel types
  // ───────────────────────────────────────────────────────────────────────────

  listTypes() {
    return this.types.find({ where: { ...fillialWhere() }, order: { sortOrder: 'ASC', id: 'ASC' } });
  }

  async getType(id: string) {
    const t = await this.types.findOne({ where: { ...fillialWhere(), id } });
    if (!t) throw new NotFoundException('fuel type not found');
    return t;
  }

  private async assertCodeFree(code: string, excludeId?: string) {
    const clash = await this.types.findOne({ where: { ...fillialWhere(), code } });
    if (clash && clash.id !== excludeId) throw new BadRequestException(`fuel_code_in_use:${code}`);
  }

  async createType(dto: CreateFuelTypeDto, actor?: PriceActor) {
    const code = dto.code.trim();
    await this.assertCodeFree(code);
    const saved = await this.types.save(
      this.types.create({
        ...dto,
        code,
        name: dto.name.trim(),
        pricePerLiter: dto.pricePerLiter ?? 0,
        litersPerKg: dto.litersPerKg ?? standardLitersPerKg(code),
      }),
    );
    if (Number(saved.pricePerLiter) > 0) {
      await this.recordPriceChange(saved, 0, Number(saved.pricePerLiter), actor);
    }
    return saved;
  }

  async updateType(id: string, dto: UpdateFuelTypeDto) {
    const t = await this.getType(id);
    if (dto.code !== undefined) {
      dto.code = dto.code.trim();
      await this.assertCodeFree(dto.code, id);
    }
    if (dto.name !== undefined) dto.name = dto.name.trim();
    // A field that was not sent is `undefined` here: the coefficient then stays as
    // stored; cleared (null) or never set → the standard one of the grade.
    const litersPerKg = dto.litersPerKg === undefined ? t.litersPerKg : dto.litersPerKg;
    Object.assign(t, dto, { litersPerKg: litersPerKg ?? standardLitersPerKg(dto.code ?? t.code) });
    return this.types.save(t);
  }

  async removeType(id: string) {
    const t = await this.getType(id);
    // No DB foreign keys in this codebase — integrity is enforced here.
    const [usedByTank, usedByColumn] = await Promise.all([
      this.tanks.findOne({ where: { ...fillialWhere(), fuelTypeId: id } }),
      this.columns.findOne({ where: { ...fillialWhere(), fuelTypeId: id } }),
    ]);
    if (usedByTank || usedByColumn) throw new BadRequestException('fuel_type_in_use');
    await this.types.softRemove(t);
    return { ok: true };
  }

  /**
   * Change one product's retail price: persist it, write the audit row, and push
   * it to every connected nozzle that sells this product. Refused while any of
   * those nozzles has an unfinished fill (filling, or stopped on the display and
   * not yet saved) — changing it would re-value fuel already dispensed.
   */
  async setPrice(id: string, pricePerLiter: number, actor?: PriceActor) {
    const t = await this.getType(id);
    const oldPrice = Number(t.pricePerLiter);
    const newPrice = Number(pricePerLiter);
    const changed = newPrice !== oldPrice;
    const columnIds = (
      await this.columns.find({ where: { ...fillialWhere(), fuelTypeId: id }, select: ['id'] })
    ).map((c) => String(c.id));

    if (changed) {
      const unfinished = this.bus?.anyUnfinishedFill();
      const blocked = unfinished?.ids
        .map((cid, i) => ({ cid: String(cid), number: unfinished.numbers[i] }))
        .filter((u) => columnIds.includes(u.cid));
      if (blocked?.length) {
        // Coded message → translated on the client (errors.price_locked_filling).
        throw new BadRequestException(`price_locked_filling:${blocked.map((b) => b.number).join(', ')}`);
      }
    }
    t.pricePerLiter = newPrice;
    const saved = await this.types.save(t);
    if (changed) await this.recordPriceChange(saved, oldPrice, newPrice, actor);
    const hardware = (await this.bus?.setPriceForColumns(columnIds, newPrice)) ?? [];
    return { fuelType: saved, hardware };
  }

  /** Best-effort audit row — a history-write failure never blocks the change. */
  private async recordPriceChange(t: FuelType, oldPrice: number, newPrice: number, actor?: PriceActor) {
    try {
      const shift = await this.tdb.repoSync(Shift).findOne({
        where: { ...fillialWhere(), status: 'open' },
        order: { openedAt: 'DESC' },
      });
      const repo = this.tdb.repoSync(PriceHistory);
      await repo.save(
        repo.create({
          oldPrice: Number(oldPrice) || 0,
          newPrice: Number(newPrice) || 0,
          fuelTypeId: t.id,
          fuelCode: t.code,
          changedById: actor?.id ?? null,
          changedByName: actor?.fullName ?? null,
          shiftId: shift?.id ?? null,
          operatorId: shift ? shift.currentOperatorId ?? shift.openedById : null,
          operatorName: shift ? shift.currentOperatorName ?? shift.openedByName : null,
          source: 'price-card',
        }),
      );
    } catch {
      /* never block the price change on a history-write hiccup */
    }
  }

  // ───────────────────────────────────────────────────────────────────────────
  // Tanks
  // ───────────────────────────────────────────────────────────────────────────

  /** Tanks of the active branch, each with its fuel type's code/name/colour
   *  flattened on (the UI never needs a second request to label a tank). */
  async listTanks() {
    const [tanks, types] = await Promise.all([
      this.tanks.find({ where: { ...fillialWhere() }, order: { number: 'ASC' } }),
      this.listTypes(),
    ]);
    const byId = new Map(types.map((t) => [String(t.id), t]));
    return tanks.map((tank) => {
      const ft = tank.fuelTypeId != null ? byId.get(String(tank.fuelTypeId)) : undefined;
      return {
        ...tank,
        liters: Number(tank.liters),
        capacityLiters: Number(tank.capacityLiters),
        minLevelLiters: Number(tank.minLevelLiters),
        avgCostPerLiter: Number(tank.avgCostPerLiter),
        fuelCode: ft?.code ?? null,
        fuelName: ft?.name ?? null,
        fuelColor: ft?.color ?? null,
        pricePerLiter: ft ? Number(ft.pricePerLiter) : 0,
        // "1 kg = ? L" of the tank's product; null (no product) → the Settings coefficient.
        litersPerKg: ft ? Number(ft.litersPerKg) || standardLitersPerKg(ft.code) : null,
      };
    });
  }

  async getTank(id: string) {
    const t = await this.tanks.findOne({ where: { ...fillialWhere(), id } });
    if (!t) throw new NotFoundException('tank not found');
    return t;
  }

  /** The identity + display snapshot a TankEvent row carries for its tank.
   *  `null` in → all-null out (the legacy Settings tank). Throws 404 for an
   *  unknown id — an event must never be booked against a tank that is not there. */
  async tankRef(tankId: string | null | undefined) {
    if (tankId == null || tankId === '') {
      return { tankId: null, tankSyncId: null, tankName: null, fuelCode: null };
    }
    const tank = await this.getTank(String(tankId));
    const ft =
      tank.fuelTypeId != null
        ? await this.types.findOne({ where: { id: tank.fuelTypeId }, withDeleted: true })
        : null;
    return { tankId: tank.id, tankSyncId: tank.syncId, tankName: tank.name, fuelCode: ft?.code ?? null };
  }

  /** "1 kg = ? L" of the product in a tank — the litres ↔ tonnes coefficient its
   *  events are snapshotted with; a product with none set has its standard one. null
   *  (no tank / no product) → the caller falls back to the Settings coefficient.
   *  Never throws. */
  async litersPerKgForTank(tankId: string | null | undefined): Promise<number | null> {
    if (tankId == null || tankId === '') return null;
    const tank = await this.tanks.findOne({ where: { id: String(tankId) }, select: ['id', 'fuelTypeId'] }).catch(() => null);
    if (tank?.fuelTypeId == null) return null;
    const ft = await this.types.findOne({ where: { id: tank.fuelTypeId }, withDeleted: true }).catch(() => null);
    return ft ? Number(ft.litersPerKg) || standardLitersPerKg(ft.code) : null;
  }

  /** Local tank for a cross-DB syncId (a CEO-panel row names its tank by it). */
  findTankBySyncId(syncId: string) {
    return this.tanks.findOne({ where: { ...fillialWhere(), syncId } });
  }

  /** Resolve + validate a fuel-type reference into the (local id, syncId) pair
   *  a Tank row carries. `null` clears it. */
  private async fuelRef(fuelTypeId: string | null | undefined) {
    if (fuelTypeId == null || fuelTypeId === '') return { fuelTypeId: null, fuelTypeSyncId: null };
    const ft = await this.getType(String(fuelTypeId));
    return { fuelTypeId: ft.id, fuelTypeSyncId: ft.syncId };
  }

  async createTank(dto: CreateTankDto) {
    const exists = await this.tanks.findOne({ where: { ...fillialWhere(), number: dto.number } });
    if (exists) throw new BadRequestException(`tank_number_in_use:${dto.number}`);
    const ref = await this.fuelRef(dto.fuelTypeId);
    return this.tanks.save(this.tanks.create({ ...dto, name: dto.name.trim(), ...ref }));
  }

  async updateTank(id: string, dto: UpdateTankDto) {
    const tank = await this.getTank(id);
    const { fuelTypeId, ...rest } = dto;
    if (fuelTypeId !== undefined) {
      const ref = await this.fuelRef(fuelTypeId);
      // Switching the product of a tank that still holds fuel would silently
      // relabel that fuel (and its cost basis) — drain / stock-take to 0 first.
      if (String(ref.fuelTypeId ?? '') !== String(tank.fuelTypeId ?? '') && Math.abs(Number(tank.liters)) > 0.0005) {
        throw new BadRequestException('tank_not_empty');
      }
      Object.assign(tank, ref);
    }
    if (rest.name !== undefined) rest.name = rest.name.trim();
    Object.assign(tank, rest);
    // save() rewrites the whole row; re-read the ledger columns first so a sale
    // that landed since getTank() is not overwritten with a stale level.
    const live = await this.tanks.findOne({ where: { id }, select: ['id', 'liters', 'avgCostPerLiter'] });
    if (live) {
      tank.liters = live.liters;
      tank.avgCostPerLiter = live.avgCostPerLiter;
    }
    return this.tanks.save(tank);
  }

  async removeTank(id: string) {
    const tank = await this.getTank(id);
    const usedByColumn = await this.columns.findOne({ where: { ...fillialWhere(), tankId: id } });
    if (usedByColumn) throw new BadRequestException('tank_in_use');
    if (Math.abs(Number(tank.liters)) > 0.0005) throw new BadRequestException('tank_not_empty');
    await this.tanks.softRemove(tank);
    return { ok: true };
  }

  // ───────────────────────────────────────────────────────────────────────────
  // Per-nozzle resolution (pump bus + sale path)
  // ───────────────────────────────────────────────────────────────────────────

  /** Fuel type, tank, retail price and cost basis of one nozzle. Never throws —
   *  a sale must always be recordable; unknowns come back null/0 with the
   *  Settings fallback applied to the price and the cost. */
  async contextForColumn(columnId: string): Promise<ColumnFuelContext> {
    const col = await this.columns
      .findOne({ where: { id: columnId }, select: ['id', 'fuelTypeId', 'tankId'] })
      .catch(() => null);
    const [ft, tank] = await Promise.all([
      col?.fuelTypeId != null ? this.types.findOne({ where: { id: col.fuelTypeId } }).catch(() => null) : null,
      col?.tankId != null ? this.tanks.findOne({ where: { id: col.tankId } }).catch(() => null) : null,
    ]);
    let pricePerLiter = ft ? Number(ft.pricePerLiter) : 0;
    let costPerLiter = tank ? Number(tank.avgCostPerLiter) : 0;
    if (!ft || !tank) {
      const s = await this.settings.get().catch(() => null);
      if (!ft) pricePerLiter = Number(s?.pricePerLiter ?? 0);
      if (!tank) costPerLiter = Number(s?.avgCostPerLiter ?? 0);
    }
    return {
      fuelTypeId: ft?.id ?? null,
      fuelTypeSyncId: ft?.syncId ?? null,
      tankSyncId: tank?.syncId ?? null,
      fuelCode: ft?.code ?? null,
      fuelName: ft?.name ?? null,
      tankId: tank?.id ?? null,
      pricePerLiter: Math.max(0, pricePerLiter) || 0,
      costPerLiter: Math.max(0, costPerLiter) || 0,
    };
  }

  /** Retail price (so'm/L) a nozzle sells at — its fuel type's price, or the
   *  Settings price for a nozzle with no fuel type. 0 = not configured. */
  async priceForColumn(columnId: string): Promise<number> {
    return (await this.contextForColumn(columnId)).pricePerLiter;
  }

  // ───────────────────────────────────────────────────────────────────────────
  // Tank ledger (ONE writer per tank — everything goes through adjustTank)
  // ───────────────────────────────────────────────────────────────────────────

  /**
   * Move a tank's level by `deltaLiters` ATOMICALLY (targeted in-statement
   * UPDATE of `liters` only — never a read-modify-write, never a whole-row save)
   * and return the new level. `tankId = null` → the legacy Settings tank.
   * Deliberately unclamped: a negative level is a real deficit.
   */
  async adjustTank(tankId: string | null, deltaLiters: number, mgr?: EntityManager): Promise<number> {
    if (tankId == null) return this.settings.adjustTank(deltaLiters, mgr);
    const runner = mgr ?? this.tanks.manager;
    await runner.query('UPDATE tanks SET liters = liters + ? WHERE id = ?', [deltaLiters, tankId]);
    return this.tankLevel(tankId, runner);
  }

  /** Current level of a tank, read through `mgr` when given so it shares the
   *  caller's transaction snapshot. `tankId = null` → the legacy Settings tank. */
  async tankLevel(tankId: string | null, mgr?: EntityManager): Promise<number> {
    if (tankId == null) {
      if (mgr) return this.settings.currentLevel(mgr);
      return Number((await this.settings.get()).tankLiters) || 0;
    }
    const row = await (mgr ?? this.tanks.manager)
      .getRepository(Tank)
      .findOne({ where: { id: tankId }, select: ['id', 'liters'] });
    return Number(row?.liters ?? 0) || 0;
  }

  /** Roll a tank's wholesale weighted average forward on a delivery. Call
   *  BEFORE adjustTank so "current litres" is the pre-delivery level:
   *      newAvg = (cur × oldAvg + deliveryCost) / (cur + deliveryLiters)   */
  async updateAvgCostOnDelivery(tankId: string | null, deliveryLiters: number, deliveryCost: number) {
    if (tankId == null) return this.settings.updateAvgCostOnDelivery(deliveryLiters, deliveryCost);
    if (!(deliveryLiters > 0) || !(deliveryCost > 0)) return;
    const tank = await this.tanks.findOne({ where: { id: tankId }, select: ['id', 'liters', 'avgCostPerLiter'] });
    if (!tank) return;
    const curLit = Math.max(0, Number(tank.liters));
    const oldAvg = Math.max(0, Number(tank.avgCostPerLiter));
    const newLit = curLit + deliveryLiters;
    const newAvg = newLit > 0 ? +((curLit * oldAvg + deliveryCost) / newLit).toFixed(2) : 0;
    await this.tanks.query('UPDATE tanks SET avgCostPerLiter = ? WHERE id = ?', [newAvg, tankId]);
    return newAvg;
  }

  /** Tell every dashboard a tank level moved. `tankId` null = the legacy tank. */
  emitTank(tankId: string | null, liters: number) {
    this.realtime.emitTank({ tankId, tankLiters: liters });
  }
}
