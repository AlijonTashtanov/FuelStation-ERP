import { ConfigService } from '@nestjs/config';

/** Tunables for the sync engine, read from env with sane defaults. */
export interface SyncConfig {
  cloudUrl: string;
  stationToken: string;
  /** Tenant + branch codes the edge identifies as to the cloud. */
  tenantCode: string;
  fillialCode: string;
  pushIntervalMs: number;
  pullIntervalMs: number;
  heartbeatIntervalMs: number;
  batchSize: number;
  outboxRetentionDays: number;
}

function num(v: unknown, def: number): number {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? n : def;
}

export function readSyncConfig(config: ConfigService): SyncConfig {
  return {
    cloudUrl: String(config.get('SYNC_CLOUD_URL') ?? '').replace(/\/+$/, ''),
    stationToken: String(config.get('STATION_TOKEN') ?? ''),
    tenantCode: String(config.get('SYNC_TENANT_CODE') ?? '').trim().toLowerCase(),
    fillialCode: String(config.get('SYNC_FILLIAL_CODE') ?? '').trim(),
    pushIntervalMs: num(config.get('SYNC_PUSH_INTERVAL_MS'), 5_000),
    pullIntervalMs: num(config.get('SYNC_PULL_INTERVAL_MS'), 30_000),
    heartbeatIntervalMs: num(config.get('SYNC_HEARTBEAT_INTERVAL_MS'), 20_000),
    batchSize: num(config.get('SYNC_BATCH_SIZE'), 100),
    outboxRetentionDays: num(config.get('SYNC_OUTBOX_RETENTION_DAYS'), 7),
  };
}
