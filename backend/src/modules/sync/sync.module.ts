import { Module } from '@nestjs/common';
import { SyncBootstrapService } from '../../common/sync/sync-bootstrap.service';
import { SyncController } from './sync.controller';
import { StationTokenGuard } from './station-token.guard';
import { SyncIngestService } from './sync-ingest.service';
import { SyncServerService } from './sync-server.service';
import { SyncPushService } from './sync-push.service';
import { SyncPullService } from './sync-pull.service';
import { SyncHeartbeatService } from './sync-heartbeat.service';
import { StationTokenRotateService } from './station-token-rotate.service';

/**
 * Hybrid-offline sync. One module, role-gated at runtime (SYNC_ROLE):
 *   edge  → SyncBootstrapService (syncId backfill) + Push/Pull/Heartbeat clients.
 *   cloud → SyncController + ingest/pull/heartbeat server.
 *   off   → everything instantiates but stays inert (services early-return).
 *
 * The sync bookkeeping tables (sync_outbox, sync_processed_events,
 * sync_pull_cursor, sync_station_status) materialize automatically: every
 * DataSource in this app is built by TenantConnectionService with an entity
 * glob over every *.entity file, so the new entities are discovered without any
 * forFeature/forRoot wiring (this codebase does not use Nest's TypeORM root).
 */
@Module({
  controllers: [SyncController],
  providers: [
    SyncBootstrapService,
    StationTokenGuard,
    SyncIngestService,
    SyncServerService,
    SyncPushService,
    SyncPullService,
    SyncHeartbeatService,
    StationTokenRotateService,
  ],
  exports: [SyncBootstrapService],
})
export class SyncModule {}
