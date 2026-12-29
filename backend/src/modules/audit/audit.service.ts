import { Injectable } from '@nestjs/common';
import { Between } from 'typeorm';
import { AuditLog } from './audit-log.entity';
import { TenantDb } from '../../common/tenant/tenant-db';

export interface AuditEvent {
  userId: string | null;
  username: string;
  method: string;
  path: string;
  ip?: string;
  userAgent?: string;
  durationMs: number;
  payload?: string | null;
  resource?: string;
  action?: string;
}

@Injectable()
export class AuditService {
  constructor(private readonly tdb: TenantDb) {}

  private get repo() {
    return this.tdb.repoSync(AuditLog);
  }

  write(event: AuditEvent) {
    return this.repo.insert({
      userId: event.userId,
      username: event.username,
      method: event.method,
      path: event.path,
      ip: event.ip ?? null,
      userAgent: event.userAgent ?? null,
      durationMs: event.durationMs,
      payload: event.payload ?? null,
      resource: event.resource ?? null,
      action: event.action ?? null,
    });
  }

  list(opts: { from?: Date; to?: Date; userId?: string; page?: number; limit?: number }) {
    const page = opts.page ?? 1;
    const limit = Math.min(opts.limit ?? 50, 500);
    const where: any = {};
    if (opts.from && opts.to) where.createdAt = Between(opts.from, opts.to);
    if (opts.userId) where.userId = opts.userId;
    return this.repo.findAndCount({
      where,
      order: { createdAt: 'DESC' },
      skip: (page - 1) * limit,
      take: limit,
    }).then(([items, total]) => ({ items, total, page, limit }));
  }
}
