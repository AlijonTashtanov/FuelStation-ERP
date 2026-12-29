import { BadRequestException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { Between } from 'typeorm';
import { AttendanceKind, AttendanceRecord } from './attendance.entity';
import { TenantDb } from '../../common/tenant/tenant-db';
import { effectiveFillialId, fillialWhere } from '../fillials/fillial-context';
import { UsersService } from '../users/users.service';
import { ShiftsService } from '../shifts/shifts.service';

@Injectable()
export class AttendanceService {
  constructor(
    private readonly tdb: TenantDb,
    private readonly users: UsersService,
    private readonly shifts: ShiftsService,
  ) {}

  private get repo() {
    return this.tdb.repoSync(AttendanceRecord);
  }
async list(opts: { userId?: string; from?: Date; to?: Date; shiftId?: string; page?: number; limit?: number }) {
  const where: any = { ...fillialWhere() };
  if (opts.userId) where.userId = opts.userId;
  if (opts.shiftId) where.shiftId = opts.shiftId;
  if (opts.from && opts.to) where.at = Between(opts.from, opts.to);
  
  const page = opts.page ?? 1;
  const limit = opts.limit ?? 50;

  const [items, total] = await this.repo.findAndCount({
    where,
    order: { at: 'DESC' },
    skip: (page - 1) * limit,
    take: limit,
  });
  return { items, total, page, limit };
}
  /** Last action for a worker — used by UI to know whether next button is in/out */
  lastFor(userId: string) {
    return this.repo.findOne({ where: { ...fillialWhere(), userId }, order: { at: 'DESC' } });
  }

  /**
   * Hozir ish joyida bo'lgan hodimlar — har bir foydalanuvchining oxirgi
   * yozuvi `check_out` bo'lmasa, faol hisoblanadi (check_in / break_start /
   * break_end). Smena yopilganda avtomatik check-out qilinmaydi, shuning
   * uchun qisqarish global ravishda olinadi.
   */
  async activelyCheckedIn(): Promise<{ count: number; users: { userId: string; userName: string; kind: AttendanceKind; at: Date }[] }> {
    const fid = effectiveFillialId();
    const rows: { userId: string; userName: string; kind: AttendanceKind; at: Date }[] = await this.repo
      .createQueryBuilder('a')
      .innerJoin(
        (qb) => {
          const sub = qb
            .select('userId', 'userId')
            .addSelect('MAX(at)', 'maxAt')
            .from(AttendanceRecord, 'x')
            .where('x.deletedAt IS NULL');
          if (fid != null) sub.andWhere('x.fillialId = :__fid', { __fid: fid });
          return sub.groupBy('userId');
        },
        'latest',
        'latest.userId = a.userId AND latest.maxAt = a.at',
      )
      .where('a.deletedAt IS NULL')
      .andWhere('a.kind != :out', { out: 'check_out' })
      .andWhere(fid != null ? 'a.fillialId = :__fid' : '1=1', fid != null ? { __fid: fid } : {})
      .select(['a.userId AS userId', 'a.userName AS userName', 'a.kind AS kind', 'a.at AS at'])
      .getRawMany();

    return { count: rows.length, users: rows };
  }

  async record(opts: {
    userId: string;
    kind: AttendanceKind;
    note?: string;
    recordedById: string;
    actorIsSuperAdmin?: boolean;
  }) {
    const u = await this.users.findById(opts.userId);
    if (!u) throw new NotFoundException('Worker not found');
    // Attendance must stay within the acting branch, and a non-super-admin must
    // not be able to clock an administrator. Without this any attendance.write
    // holder could falsify hours for ANY user in ANY branch (payroll fraud).
    const fid = effectiveFillialId();
    if (fid != null && u.fillialId !== fid)
      throw new ForbiddenException('Worker does not belong to this branch');
    if (!opts.actorIsSuperAdmin && (await this.users.isSuperAdminRole(u.roleId)))
      throw new ForbiddenException('Cannot record attendance for an administrator');
    const r = await this.users.findById(opts.recordedById);
    const last = await this.lastFor(opts.userId);

    // simple state-machine validation
if (opts.kind === 'check_in' && last && last.kind !== 'check_out')
  throw new BadRequestException('common.worker_is_already_checked_in');

if (opts.kind === 'check_out' && (!last || last.kind === 'check_out'))
  throw new BadRequestException('common.worker_is_not_checked_in');

if (opts.kind === 'break_start' && (!last || last.kind === 'check_out' || last.kind === 'break_start'))
  throw new BadRequestException('common.cannot_start_break');

if (opts.kind === 'break_end' && (!last || last.kind !== 'break_start'))
  throw new BadRequestException('common.no_break_in_progress');

    const shiftId = await this.shifts.getCurrentOpenShiftId();
    return this.repo.save(this.repo.create({
      userId: opts.userId,
      userName: u.fullName,
      shiftId,
      kind: opts.kind,
      at: new Date(),
      recordedById: opts.recordedById,
      recordedByName: r?.fullName ?? 'unknown',
      note: opts.note ?? null,
    }));
  }

  /** Monthly report: hours worked per worker */
  async monthlyReport(year: number, month: number) {
    const from = new Date(year, month - 1, 1);
    const to = new Date(year, month, 1);
    const rows = await this.repo.find({
      where: { ...fillialWhere(), at: Between(from, to) },
      order: { userId: 'ASC', at: 'ASC' },
    });

    const byUser = new Map<string, { name: string; minutes: number; lastIn?: Date; onBreak?: Date }>();
    for (const r of rows) {
      const e = byUser.get(r.userId) ?? { name: r.userName, minutes: 0 };
      byUser.set(r.userId, e);
      if (r.kind === 'check_in') e.lastIn = r.at;
      if (r.kind === 'check_out' && e.lastIn) {
        e.minutes += Math.max(0, (+r.at - +e.lastIn) / 60_000);
        e.lastIn = undefined;
      }
      if (r.kind === 'break_start') e.onBreak = r.at;
      if (r.kind === 'break_end' && e.onBreak) {
        e.minutes -= Math.max(0, (+r.at - +e.onBreak) / 60_000);
        e.onBreak = undefined;
      }
    }
    return Array.from(byUser, ([userId, v]) => ({
      userId,
      name: v.name,
      hours: +(v.minutes / 60).toFixed(2),
    }));
  }
}
