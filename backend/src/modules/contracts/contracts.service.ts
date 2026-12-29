import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { LessThanOrEqual } from 'typeorm';
import { Contract, ContractStatus } from './contract.entity';
import { TenantDb } from '../../common/tenant/tenant-db';
import { effectiveFillialId, fillialWhere } from '../fillials/fillial-context';
import { ClientsService } from '../clients/clients.service';

@Injectable()
export class ContractsService {
  constructor(
    private readonly tdb: TenantDb,
    private readonly clients: ClientsService,
  ) {}

  private get repo() {
    return this.tdb.repoSync(Contract);
  }

  async list(opts: {
    clientId?: string;
    status?: string;
    page?: number;
    limit?: number;
  }) {
    const page = Math.max(1, opts.page ?? 1);
    const limit = Math.min(Math.max(1, opts.limit ?? 50), 500);
    const where: any = { ...fillialWhere() };
    if (opts.clientId) where.clientId = opts.clientId;
    if (opts.status) where.status = opts.status;
    const [items, total] = await this.repo.findAndCount({
      where,
      order: { validTo: 'DESC' },
      skip: (page - 1) * limit,
      take: limit,
    });
    return { items, total, page, limit };
  }

  get(id: string) {
    return this.repo.findOne({ where: { ...fillialWhere(), id } });
  }

  async create(dto: Partial<Contract>) {
    const c = await this.clients.get(dto.clientId!);
    if (!c) throw new NotFoundException('Client not found');
    if (await this.repo.findOne({ where: { number: dto.number! } }))
      throw new BadRequestException('Number already used');
    return this.repo.save(this.repo.create({ ...dto, clientName: c.name }));
  }

  async update(id: string, dto: Partial<Contract>) {
    const ct = await this.get(id);
    if (!ct) throw new NotFoundException();
    Object.assign(ct, dto);
    return this.repo.save(ct);
  }

  async remove(id: string) {
    const ct = await this.get(id);
    if (!ct) throw new NotFoundException();
    await this.repo.softRemove(ct);
    return { ok: true };
  }

  async expirySweep() {
    const today = new Date().toISOString().slice(0, 10);
    const fid = effectiveFillialId();
    const qb = this.repo
      .createQueryBuilder()
      .update(Contract)
      .set({ status: 'expired' })
      .where('status = :a AND validTo < :t', { a: 'active', t: today });
    if (fid != null) qb.andWhere('fillialId = :__fid', { __fid: fid });
    await qb.execute();
  }

  /** contracts expiring in the next N days */
  upcomingExpirations(days = 30) {
    const cutoff = new Date(Date.now() + days * 86_400_000).toISOString().slice(0, 10);
    return this.repo.find({
      where: { ...fillialWhere(), status: 'active' as ContractStatus, validTo: LessThanOrEqual(cutoff) as any },
      order: { validTo: 'ASC' },
    });
  }
}
