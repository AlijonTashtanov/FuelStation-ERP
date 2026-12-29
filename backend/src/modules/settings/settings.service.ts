import { BadRequestException, forwardRef, Inject, Injectable } from '@nestjs/common';
import type { EntityManager } from 'typeorm';
import { Settings } from './settings.entity';
import { PriceHistory } from './price-history.entity';
import { Shift } from '../shifts/shift.entity';
import { Fillial } from '../fillials/fillial.entity';
import { effectiveFillialId, fillialWhere } from '../fillials/fillial-context';
import { UpdateSettingsDto } from './dto/settings.dto';
import { ColumnsBusService } from '../columns/serial/columns-bus.service';
import { TenantDb } from '../../common/tenant/tenant-db';

/** Acting user attached to a price change (from the request `req.user`). */
export interface PriceActor {
  id?: string;
  fullName?: string;
}

@Injectable()
export class SettingsService {
  constructor(
    private readonly tdb: TenantDb,
    @Inject(forwardRef(() => ColumnsBusService))
    private readonly bus?: ColumnsBusService, // optional to avoid cycle at boot
  ) {}

  private get repo() {
    return this.tdb.repoSync(Settings);
  }
  private get fillialRepo() {
    return this.tdb.repoSync(Fillial);
  }
  private get priceHistoryRepo() {
    return this.tdb.repoSync(PriceHistory);
  }

  /** Write one price-history row. Best-effort: a history-write failure must
   *  never block the actual price change. Captures the acting user and the
   *  current open shift / on-duty operator at the moment of the change. */
  private async recordPriceChange(
    oldPrice: number,
    newPrice: number,
    source: 'settings' | 'price-card',
    actor?: PriceActor,
  ): Promise<void> {
    try {
      const shift = await this.tdb.repoSync(Shift).findOne({
        where: { ...fillialWhere(), status: 'open' },
        order: { openedAt: 'DESC' },
      });
      await this.priceHistoryRepo.save(
        this.priceHistoryRepo.create({
          oldPrice: Number(oldPrice) || 0,
          newPrice: Number(newPrice) || 0,
          changedById: actor?.id ?? null,
          changedByName: actor?.fullName ?? null,
          shiftId: shift?.id ?? null,
          operatorId: shift ? shift.currentOperatorId ?? shift.openedById : null,
          operatorName: shift ? shift.currentOperatorName ?? shift.openedByName : null,
          source,
        }),
      );
    } catch {
      /* never block the price change on a history-write hiccup */
    }
  }

  /** Paginated price-change history for the active branch, newest first. */
  async priceHistory(opts: { page?: number; limit?: number }) {
    const page = Math.max(1, opts.page ?? 1);
    const limit = Math.min(Math.max(1, opts.limit ?? 50), 500);
    const [items, total] = await this.priceHistoryRepo.findAndCount({
      where: { ...fillialWhere() },
      order: { createdAt: 'DESC' },
      skip: (page - 1) * limit,
      take: limit,
    });
    return { items, total, page, limit };
  }

  /** The branch whose settings apply right now: the request session branch, the
   *  terminal default outside a request, or — as a last resort at very early
   *  boot — the first/created fillial. */
  private async resolveFillialId(): Promise<string> {
    const fid = effectiveFillialId();
    if (fid) return fid;
    const f = await this.fillialRepo.findOne({ where: {}, order: { id: 'ASC' } });
    if (f) return f.id;
    const created = await this.fillialRepo.save(
      this.fillialRepo.create({ name: 'AZS', code: 'AZS-1', active: true }),
    );
    return created.id;
  }

  /** Settings for the active branch. Auto-creates a default row (entity column
   *  defaults) for the branch on first access. */
  async get(): Promise<Settings> {
    const fillialId = await this.resolveFillialId();
    let s = await this.repo.findOne({ where: { fillialId } });
    if (!s) s = await this.repo.save(this.repo.create({ fillialId }));
    return s;
  }

  async update(dto: UpdateSettingsDto, actor?: PriceActor) {
    const cur = await this.get();
    const oldPrice = Number(cur.pricePerLiter);
    const priceChanged =
      dto.pricePerLiter !== undefined && Number(dto.pricePerLiter) !== oldPrice;
    if (priceChanged) {
      // Safety: do not change price while ANY column has an unfinished fill —
      // actively filling OR stopped on the tablo (not yet Sbros'd). Changing it
      // would re-value the fuel already dispensed on that tablo.
      const f = this.bus?.anyUnfinishedFill();
      if (f?.any) {
        // Coded message → translated on the client (errors.price_locked_filling).
        // Pass column NUMBERS (not DB ids) so the alert reads "№1".
        throw new BadRequestException(`price_locked_filling:${f.numbers.join(', ')}`);
      }
    }
    Object.assign(cur, dto);
    // Note: pushing the price to the pump over serial lives in updatePrice()
    // (POST /settings/price) — the dedicated path the price card uses.
    const saved = await this.repo.save(cur);
    if (priceChanged) {
      await this.recordPriceChange(oldPrice, Number(saved.pricePerLiter), 'settings', actor);
      // No serial push here (see note above), but the drivers' LEDGER price must
      // follow settings — pult-fill live totals and sale rows price from it.
      await this.bus?.setLedgerPriceAll(Number(saved.pricePerLiter));
    }
    return saved;
  }

  /**
   * Dedicated price-save: persist the per-liter price to the DB and push it to
   * the dispenser firmware over serial. Returns the saved settings plus the
   * per-column hardware result so the UI can show whether the pump accepted it.
   */
  async updatePrice(pricePerLiter: number, actor?: PriceActor) {
    const cur = await this.get();
    const oldPrice = Number(cur.pricePerLiter);
    const changed = Number(pricePerLiter) !== oldPrice;
    if (changed) {
      // Block while any column has an unfinished fill (filling or on the tablo).
      const f = this.bus?.anyUnfinishedFill();
      if (f?.any) {
        // Coded message → translated on the client (errors.price_locked_filling).
        // Pass column NUMBERS (not DB ids) so the alert reads "№1".
        throw new BadRequestException(`price_locked_filling:${f.numbers.join(', ')}`);
      }
    }
    cur.pricePerLiter = pricePerLiter;
    const saved = await this.repo.save(cur);
    if (changed) {
      await this.recordPriceChange(oldPrice, Number(saved.pricePerLiter), 'price-card', actor);
    }
    const hardware = (await this.bus?.setPriceAll(Number(saved.pricePerLiter))) ?? [];
    return { settings: saved, hardware };
  }

  async adjustTank(deltaLiters: number, mgr?: EntityManager) {
    // Ensure the per-fillial row exists, then adjust ATOMICALLY. The previous
    // read-modify-write + save(cur) lost concurrent deltas when several columns
    // dispensed at once (or a delivery overlapped a fill), and rewrote the WHOLE
    // row (clobbering a concurrent avgCost update). This targeted UPDATE touches
    // ONLY tankLiters and does the math in-statement. `mgr` runs it inside a
    // caller's transaction.
    // The level is a LEDGER balance and is deliberately NOT clamped at zero: a
    // clamp silently discarded every litre sold past 0 (the deficit was lost
    // forever and the next delivery read too high), made a storno at 0 a no-op,
    // and contradicted the CEO's ledger-derived estimate. A negative level is a
    // real signal (opening stock / delivery never recorded) that the UI shows in
    // red; the operator settles it with a measured `inventory` event.
    const s = await this.get();
    const runner = mgr ?? this.repo.manager;
    await runner.query(
      'UPDATE settings SET tankLiters = tankLiters + ? WHERE id = ?',
      [deltaLiters, s.id],
    );
    const row = await runner.getRepository(Settings).findOne({ where: { id: s.id } });
    return Number(row?.tankLiters ?? 0);
  }

  /** Current tank level for the active branch, read THROUGH a caller's
   *  transaction manager so it shares that transaction's snapshot with other
   *  reads in it. The remote stock-take booking needs level + sales + movements
   *  from one consistent snapshot (else a sale landing between a pre-transaction
   *  level read and the booking could be counted twice); reading the level here,
   *  inside the transaction, guarantees that consistency. */
  async currentLevel(mgr: EntityManager): Promise<number> {
    const fid = effectiveFillialId();
    const row = await mgr.getRepository(Settings).findOne({
      where: fid != null ? { fillialId: fid } : {},
    });
    return Number(row?.tankLiters ?? 0) || 0;
  }

  /** Roll the wholesale weighted-average forward on a fresh tank delivery:
   *      newAvg = (currentTankLiters * oldAvg + deliveryCost) / (currentTankLiters + deliveryLiters)
   *  Must be called BEFORE `adjustTank` so the "current" litres reflect the
   *  pre-delivery state. If the tank is currently empty (no oldAvg basis),
   *  the delivery cost-per-litre becomes the new avg directly. */
  async updateAvgCostOnDelivery(deliveryLiters: number, deliveryCost: number) {
    if (!(deliveryLiters > 0) || !(deliveryCost > 0)) return;
    const cur = await this.get();
    const curLit = Math.max(0, Number(cur.tankLiters));
    const oldAvg = Math.max(0, Number(cur.avgCostPerLiter));
    const oldValue = curLit * oldAvg;
    const newValue = oldValue + deliveryCost;
    const newLit = curLit + deliveryLiters;
    const newAvg = newLit > 0 ? +(newValue / newLit).toFixed(2) : 0;
    // Targeted UPDATE of ONLY avgCostPerLiter — a whole-row save(cur) here would
    // rewrite tankLiters with a stale value and clobber a concurrent adjustTank.
    await this.repo.query('UPDATE settings SET avgCostPerLiter = ? WHERE id = ?', [newAvg, cur.id]);
    return newAvg;
  }
}
