import { Logger } from '@nestjs/common';
import { AdvancedConsoleLogger, type QueryRunner } from 'typeorm';
import { breadcrumb } from '../diag/stall-recorder';

/**
 * TypeORM logger that puts slow queries into the application log (Nest → winston → `logs/`) instead of
 * the console the edge never shows. Everything else behaves like the default console logger with the
 * same options. Used with `maxQueryExecutionTime`: on an edge every SQLite call is synchronous, so a
 * query that takes seconds is a stall of the whole backend — the dongles only see host silence
 * (asaka 2026-11-08: a 4 s stall with nothing in the log to name it).
 */
export class SlowQueryLogger extends AdvancedConsoleLogger {
  private readonly nest = new Logger('TypeORM');

  /** TypeORM calls this before every query runs — a breadcrumb for the stall recorder (what a stall was in). */
  override logQuery(query: string, parameters?: unknown[], queryRunner?: QueryRunner): void {
    breadcrumb(`sql ${query.slice(0, 120)}`);
    super.logQuery(query, parameters as any[], queryRunner);
  }

  override logQuerySlow(time: number, query: string, parameters?: unknown[]): void {
    const params = parameters?.length ? ` -- params ${JSON.stringify(parameters).slice(0, 200)}` : '';
    this.nest.warn(`slow query ${time} ms: ${query.slice(0, 400)}${params}`);
  }
}
