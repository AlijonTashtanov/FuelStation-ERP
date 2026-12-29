import { Injectable, NotFoundException } from '@nestjs/common';
import { Between } from 'typeorm';
import { Expense, ExpenseCategory } from './expense.entity';
import { TenantDb } from '../../common/tenant/tenant-db';
import { fillialWhere, scopeFillial } from '../fillials/fillial-context';
import { UsersService } from '../users/users.service';
import { ShiftsService } from '../shifts/shifts.service';

@Injectable()
export class ExpensesService {
  constructor(
    private readonly tdb: TenantDb,
    private readonly users: UsersService,
    private readonly shifts: ShiftsService,
  ) {}

  private get repo() {
    return this.tdb.repoSync(Expense);
  }

  async list(opts: {
    from?: Date;
    to?: Date;
    shiftId?: string;
    category?: ExpenseCategory;
    page?: number;
    limit?: number;
  }) {
    const page = Math.max(1, opts.page ?? 1);
    const limit = Math.min(Math.max(1, opts.limit ?? 50), 500);
    const where: any = { ...fillialWhere() };
    if (opts.shiftId) where.shiftId = opts.shiftId;
    if (opts.category) where.category = opts.category;
    if (opts.from && opts.to) where.spentAt = Between(opts.from, opts.to);
    const [items, total] = await this.repo.findAndCount({
      where,
      order: { spentAt: 'DESC' },
      skip: (page - 1) * limit,
      take: limit,
    });
    return { items, total, page, limit };
  }

  async create(opts: {
    title: string;
    amount: number;
    category: ExpenseCategory;
    note?: string;
    authorId: string;
  }) {
    const u = await this.users.findById(opts.authorId);
    const shiftId = await this.shifts.getCurrentOpenShiftId();
    const e = await this.repo.save(this.repo.create({
      title: opts.title,
      amount: opts.amount,
      category: opts.category,
      note: opts.note ?? null,
      authorId: opts.authorId,
      authorName: u?.fullName ?? 'unknown',
      spentAt: new Date(),
      shiftId,
    }));
    if (shiftId) await this.shifts.incrementExpenses(shiftId, opts.amount);
    return e;
  }

  async listAll(opts: { from?: Date; to?: Date; category?: ExpenseCategory; shiftId?: string }) {
    const where: any = { ...fillialWhere() };
    if (opts.category) where.category = opts.category;
    if (opts.shiftId) where.shiftId = opts.shiftId;
    if (opts.from && opts.to) where.spentAt = Between(opts.from, opts.to);
    return this.repo.find({ where, order: { spentAt: 'DESC' } });
  }

  async categoryTotals(opts: { from?: Date; to?: Date; shiftId?: string }) {
    const qb = this.repo
      .createQueryBuilder('e')
      .select('e.category', 'category')
      .addSelect('COALESCE(SUM(e.amount),0)', 'amount')
      .addSelect('COUNT(*)', 'count')
      .where('e.deletedAt IS NULL');
    scopeFillial(qb, 'e');
    if (opts.from && opts.to) {
      qb.andWhere('e.spentAt BETWEEN :from AND :to', { from: opts.from, to: opts.to });
    }
    if (opts.shiftId) {
      qb.andWhere('e.shiftId = :sh', { sh: opts.shiftId });
    }
    const rows = await qb.groupBy('e.category').getRawMany<{ category: string; amount: string; count: string }>();
    return rows.map((r) => ({
      category: r.category as ExpenseCategory,
      amount: Number(r.amount),
      count: Number(r.count),
    }));
  }

  async remove(id: string) {
    const e = await this.repo.findOne({ where: { ...fillialWhere(), id } });
    if (!e) throw new NotFoundException();
    await this.repo.softRemove(e);
    return { ok: true };
  }
}
