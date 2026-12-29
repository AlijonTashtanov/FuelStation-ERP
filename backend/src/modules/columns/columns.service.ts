import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { FuelColumn } from './column.entity';
import { TenantDb } from '../../common/tenant/tenant-db';
import { CreateColumnDto, UpdateColumnDto } from './dto/column.dto';
import { fillialWhere } from '../fillials/fillial-context';
import { FuelType } from '../fuel/fuel-type.entity';
import { Tank } from '../fuel/tank.entity';

@Injectable()
export class ColumnsService {
  constructor(private readonly tdb: TenantDb) {}

  private get repo() {
    return this.tdb.repoSync(FuelColumn);
  }

  list() {
    return this.repo.find({ where: { ...fillialWhere() }, order: { number: 'ASC' } });
  }

  get(id: string) {
    return this.repo.findOne({ where: { ...fillialWhere(), id } });
  }

  /** A physical COM port maps to exactly one serial handle, so at most one ACTIVE
   *  column per fillial may hold it — otherwise two drivers fight over the port
   *  (the bug where columns 1 and 3 both grabbed /dev/ttyACM0). Empty port = "not
   *  wired yet", exempt. Inactive columns never open their port, so they don't
   *  reserve it. `excludeId` skips the row being updated. */
  private async assertPortFree(
    row: { comPort?: string | null; active: boolean; protocol?: string | null; deviceAddress?: number | null },
    excludeId?: string,
  ) {
    const port = (row.comPort ?? '').trim();
    const dart = row.protocol === 'dart';
    const address = Number(row.deviceAddress ?? 1);
    // DART addresses are the 32 values 50h..6Fh on the wire.
    if (dart && !(Number.isInteger(address) && address >= 1 && address <= 32)) {
      throw new BadRequestException(`dart_address_range:${row.deviceAddress}`);
    }
    if (!port || !row.active) return;
    const others = await this.repo.find({ where: { ...fillialWhere(), comPort: port, active: true } });
    for (const other of others) {
      if (other.id === excludeId) continue;
      // Benzin ERP: an RS-485 line is multi-drop — DART nozzles SHARE the port
      // (one driver each, one bus per port) as long as their addresses differ.
      // Any other mix would still be two drivers fighting over one handle.
      if (!(dart && other.protocol === 'dart')) {
        // Coded message → translated on the client (errors.com_port_in_use).
        throw new BadRequestException(`com_port_in_use:${port}`);
      }
      if (Number(other.deviceAddress) === address) {
        throw new BadRequestException(`dart_address_in_use:${address}`);
      }
    }
  }

  /** Benzin ERP: validate a nozzle's product / tank references (no DB foreign
   *  keys in this codebase — integrity lives here). Both must exist in this
   *  branch, and a tank must hold the nozzle's product: a nozzle selling AI-95
   *  out of the AI-92 tank would corrupt both stock ledgers. `undefined` = not
   *  in this patch, `null`/'' = clear. Returns the normalised pair to assign. */
  private async resolveFuelRefs(
    dto: { fuelTypeId?: string | null; tankId?: string | null },
    current?: FuelColumn,
  ): Promise<{ fuelTypeId: string | null; tankId: string | null }> {
    const norm = (v: string | null | undefined, cur: string | null | undefined) =>
      v === undefined ? (cur ?? null) : v === null || v === '' ? null : String(v);
    const fuelTypeId = norm(dto.fuelTypeId, current?.fuelTypeId);
    const tankId = norm(dto.tankId, current?.tankId);
    if (fuelTypeId != null) {
      const ft = await this.tdb.repoSync(FuelType).findOne({ where: { ...fillialWhere(), id: fuelTypeId } });
      if (!ft) throw new BadRequestException('fuel_type_not_found');
    }
    if (tankId != null) {
      const tank = await this.tdb.repoSync(Tank).findOne({ where: { ...fillialWhere(), id: tankId } });
      if (!tank) throw new BadRequestException('tank_not_found');
      if (fuelTypeId == null) throw new BadRequestException('tank_requires_fuel_type');
      if (String(tank.fuelTypeId ?? '') !== fuelTypeId) throw new BadRequestException('tank_fuel_mismatch');
    }
    return { fuelTypeId, tankId };
  }

  async create(dto: CreateColumnDto) {
    // Column number is unique PER FILLIAL — each station numbers its own pumps,
    // so branch A's column #1 doesn't block branch B's column #1.
    const exists = await this.repo.findOne({ where: { ...fillialWhere(), number: dto.number } });
    if (exists) throw new BadRequestException(`column_number_in_use:${dto.number}`);
    // active defaults to true (entity default) when the DTO omits it.
    await this.assertPortFree({
      comPort: dto.comPort,
      active: dto.active ?? true,
      protocol: dto.protocol ?? null,
      deviceAddress: dto.deviceAddress ?? 1,
    });
    const refs = await this.resolveFuelRefs(dto);
    const col = this.repo.create({ ...dto, ...refs });
    // A 902 baseline captured during the setup test gets a read timestamp.
    if (dto.lastLifetimeCounterL != null) col.lastLifetimeCounterAt = new Date();
    return this.repo.save(col);
  }

  async update(id: string, dto: UpdateColumnDto) {
    const col = await this.get(id);
    if (!col) throw new NotFoundException();
    // deactivationReason is optional — the operator may deactivate without one.
    // Only re-validate when the patch touches the port or the active flag — so
    // editing unrelated fields on a pre-existing duplicate isn't blocked, while
    // any change that could CREATE a conflict is still caught.
    if (
      dto.comPort !== undefined ||
      dto.active !== undefined ||
      dto.protocol !== undefined ||
      dto.deviceAddress !== undefined
    ) {
      await this.assertPortFree(
        {
          comPort: dto.comPort ?? col.comPort,
          active: dto.active ?? col.active,
          protocol: dto.protocol !== undefined ? dto.protocol : col.protocol,
          deviceAddress: dto.deviceAddress ?? col.deviceAddress,
        },
        id,
      );
    }
    const refs =
      dto.fuelTypeId !== undefined || dto.tankId !== undefined ? await this.resolveFuelRefs(dto, col) : null;
    // A field the patch does not name arrives as an own `undefined` property of the
    // DTO; copied over, it made `active` falsy and the caller CLOSED the live column.
    const patch = Object.fromEntries(Object.entries(dto).filter(([, v]) => v !== undefined));
    Object.assign(col, patch, refs ?? {});
    // A freshly tested 902 baseline gets its read timestamp stamped here.
    if (dto.lastLifetimeCounterL != null) col.lastLifetimeCounterAt = new Date();
    return this.repo.save(col);
  }

  async remove(id: string) {
    const c = await this.get(id);
    if (!c) throw new NotFoundException();
    await this.repo.softRemove(c);
    return { ok: true };
  }
}
