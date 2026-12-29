import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { Between, In } from 'typeorm';
import {
  RequestItem,
  RequestPriority,
  RequestStatus,
  RequestUnit,
  StationRequest,
  StationRequestType,
} from './station-request.entity';
import { TenantDb } from '../../common/tenant/tenant-db';
import { fillialWhere } from '../fillials/fillial-context';
import { UsersService } from '../users/users.service';
import { RealtimeGateway } from '../realtime/realtime.gateway';

const TYPES: StationRequestType[] = ['gas', 'stationery', 'spare_parts', 'other'];
const UNITS: RequestUnit[] = ['liter', 'tonne', 'kg', 'dona', 'komplekt', 'quti', 'metr'];

@Injectable()
export class RequestsService {
  constructor(
    private readonly tdb: TenantDb,
    private readonly users: UsersService,
    private readonly realtime: RealtimeGateway,
  ) {}

  private get repo() {
    return this.tdb.repoSync(StationRequest);
  }

  /** Normalise + validate incoming line items; returns [items, total]. */
  private normItems(raw: unknown): [RequestItem[] | null, number] {
    if (raw == null) return [null, 0];
    if (!Array.isArray(raw)) throw new BadRequestException('items must be an array');
    const items: RequestItem[] = [];
    let total = 0;
    for (const r of raw as any[]) {
      const name = String(r?.name ?? '').trim();
      const qty = Number(r?.qty);
      const unitPrice = Number(r?.unitPrice ?? 0);
      if (!name) throw new BadRequestException('item name is required');
      if (!Number.isFinite(qty) || qty <= 0) throw new BadRequestException('item qty must be > 0');
      if (!Number.isFinite(unitPrice) || unitPrice < 0) throw new BadRequestException('item price invalid');
      const source = r?.source != null ? String(r.source).trim() : undefined;
      items.push({ name, qty, unitPrice, ...(source ? { source } : {}) });
      total += qty * unitPrice;
    }
    return [items.length ? items : null, Math.round(total * 100) / 100];
  }

  async list(opts: {
    from?: Date;
    to?: Date;
    type?: StationRequestType;
    status?: RequestStatus;
    page?: number;
    limit?: number;
  }) {
    const page = Math.max(1, opts.page ?? 1);
    const limit = Math.min(Math.max(1, opts.limit ?? 50), 500);
    const where: any = { ...fillialWhere() };
    if (opts.type) where.type = opts.type;
    if (opts.status) where.status = opts.status;
    if (opts.from && opts.to) where.createdAt = Between(opts.from, opts.to);
    const [items, total] = await this.repo.findAndCount({
      where,
      // Newest first; the sidebar badge (pendingCount) is what flags the `new` ones.
      order: { createdAt: 'DESC' },
      skip: (page - 1) * limit,
      take: limit,
    });
    return { items, total, page, limit };
  }

  /** Count of still-`new` requests for the acting branch — the menu badge. */
  async pendingCount() {
    return this.repo.count({ where: { ...fillialWhere(), status: In(['new']) } });
  }

  async create(opts: {
    type: StationRequestType;
    title?: string;
    priority?: RequestPriority;
    quantityValue?: number | null;
    quantityUnit?: RequestUnit | null;
    items?: unknown;
    note?: string | null;
    authorId: string;
  }) {
    if (!TYPES.includes(opts.type)) throw new BadRequestException('invalid type');
    const title = String(opts.title ?? '').trim();
    // A gas request speaks for itself — its title is optional (stored empty);
    // every other kind needs one.
    if (!title && opts.type !== 'gas') throw new BadRequestException('title is required');

    let quantityValue: number | null = null;
    let quantityUnit: RequestUnit | null = null;
    let items: RequestItem[] | null = null;
    let totalAmount = 0;

    if (opts.type === 'gas') {
      // The amount is optional — the operator may not know how much is needed.
      if (opts.quantityValue != null) {
        quantityValue = Number(opts.quantityValue);
        if (!Number.isFinite(quantityValue) || quantityValue <= 0) {
          throw new BadRequestException('quantityValue must be > 0');
        }
        quantityUnit = opts.quantityUnit && UNITS.includes(opts.quantityUnit) ? opts.quantityUnit : 'liter';
      }
    } else if (opts.type === 'stationery' || opts.type === 'spare_parts') {
      [items, totalAmount] = this.normItems(opts.items);
      if (!items) throw new BadRequestException('at least one item is required');
    }

    const u = await this.users.findById(opts.authorId);
    const row = await this.repo.save(
      this.repo.create({
        type: opts.type,
        priority: opts.priority === 'urgent' ? 'urgent' : 'normal',
        title,
        quantityValue,
        quantityUnit,
        items,
        totalAmount,
        note: opts.note?.trim() || null,
        authorId: opts.authorId,
        authorName: u?.fullName ?? 'unknown',
        status: 'new',
        source: 'edge',
      }),
    );
    this.realtime.emitRequest('new', { id: row.id, type: row.type, title: row.title, priority: row.priority });
    return row;
  }

  /** Branch edits its OWN request while it is still `new` (unreviewed). Once the
   *  CEO's decision has been pulled down the row is read-only here. */
  async update(
    id: string,
    patch: {
      title?: string;
      priority?: RequestPriority;
      quantityValue?: number | null;
      quantityUnit?: RequestUnit | null;
      items?: unknown;
      note?: string | null;
    },
  ) {
    const row = await this.repo.findOne({ where: { ...fillialWhere(), id } });
    if (!row) throw new NotFoundException();
    if (row.status !== 'new') throw new BadRequestException('request_not_new');

    if (patch.title !== undefined) {
      const t = String(patch.title).trim();
      if (!t && row.type !== 'gas') throw new BadRequestException('title is required');
      row.title = t;
    }
    if (patch.priority !== undefined) row.priority = patch.priority === 'urgent' ? 'urgent' : 'normal';
    if (patch.note !== undefined) row.note = patch.note?.trim() || null;

    if (row.type === 'gas') {
      if (patch.quantityValue !== undefined) {
        if (patch.quantityValue == null) {
          row.quantityValue = null; // the amount is optional — null clears it
        } else {
          const q = Number(patch.quantityValue);
          if (!Number.isFinite(q) || q <= 0) throw new BadRequestException('quantityValue must be > 0');
          row.quantityValue = q;
        }
      }
      if (patch.quantityUnit !== undefined) {
        row.quantityUnit = patch.quantityUnit && UNITS.includes(patch.quantityUnit) ? patch.quantityUnit : 'liter';
      }
      // A unit only means something next to an amount.
      if (row.quantityValue == null) row.quantityUnit = null;
      else if (!row.quantityUnit) row.quantityUnit = 'liter';
    } else if ((row.type === 'stationery' || row.type === 'spare_parts') && patch.items !== undefined) {
      const [items, total] = this.normItems(patch.items);
      if (!items) throw new BadRequestException('at least one item is required');
      row.items = items;
      row.totalAmount = total;
    }
    return this.repo.save(row);
  }

  /** Branch cancels its OWN request — only while it is still `new`; a decided
   *  request stays on the books. */
  async remove(id: string) {
    const row = await this.repo.findOne({ where: { ...fillialWhere(), id } });
    if (!row) throw new NotFoundException();
    if (row.status !== 'new') throw new BadRequestException('request_not_new');
    await this.repo.softRemove(row);
    return { ok: true };
  }
}
