import { EntityTarget } from 'typeorm';
import { Sale } from '../sales/sale.entity';
import { Shift, ShiftComment } from '../shifts/shift.entity';
import { AttendanceRecord } from '../attendance/attendance.entity';
import { ClientRefuel } from '../refuels/refuel.entity';
import { Expense } from '../expenses/expense.entity';
import { TankEvent } from '../tank/tank-event.entity';
import { ColumnDeviceEvent } from '../columns/column-device-event.entity';
import { ClientPayment, CorporateClient, ClientVehicle } from '../clients/client.entity';
import { PriceHistory } from '../settings/price-history.entity';
import { Contract } from '../contracts/contract.entity';
import { StationAlert } from '../alerts/station-alert.entity';
import { StationRequest } from '../requests/station-request.entity';
import { SaleExclusion } from '../sale-exclusions/sale-exclusion.entity';
import { StationPolicy } from '../station-policy/station-policy.entity';
import { FuelType } from '../fuel/fuel-type.entity';
import { Tank } from '../fuel/tank.entity';

/**
 * STATIC allowlist of entities the cloud will accept on ingest, keyed by the
 * class name the edge stamps into each outbox event (`metadata.name`). This is
 * deliberately NOT a dynamic `getRepository(name)` — the cloud must never let
 * the wire name an arbitrary table. Only station-owned entities appear here;
 * anything else is rejected.
 *
 * Keep in sync with the @SyncOwned('station') decorations.
 */
export const INGESTABLE: Record<string, EntityTarget<any>> = {
  Sale,
  Shift,
  ShiftComment,
  AttendanceRecord,
  ClientRefuel,
  Expense,
  TankEvent,
  ColumnDeviceEvent,
  ClientPayment,
  // Corporate clients + their vehicles are created/edited/deleted ON the station
  // and push edge→cloud (so the CEO sees them). The vehicle→client link travels
  // as `clientSyncId` and is resolved to the cloud's local `clientId` on ingest
  // (see SYNC_REF_RESOLVERS + SyncIngestService).
  CorporateClient,
  ClientVehicle,
  // Price changes happen ON the station (pricePerLiter is edge-owned — see
  // SETTINGS_AUTHORITATIVE_FIELDS), so their history pushes edge→cloud.
  PriceHistory,
  // Station-raised operational alerts (e.g. price_mismatch) — a pure one-way
  // edge→cloud push (like Sale): the CEO panel reads them as its notification
  // feed. Deliberately NOT in PULLABLE — the cloud is a read-model for alerts and
  // never mints or sends them back down.
  StationAlert,
  // Branch → CEO requests («Ariza»): raised at the terminal, pushed edge→cloud
  // so the CEO panel sees them. The panel's decision is written on the cloud
  // copy and comes back DOWN through the pull — a two-way row whose columns are
  // split by owner, see CLOUD_OWNED_COLUMNS.
  StationRequest,
  // Benzin ERP: products (with their station-set retail prices) and storage
  // tanks are configured ON the station and push edge→cloud so the CEO panel
  // can label sales and show per-tank stock. A tank references its product and
  // a tank event its tank by syncId (SYNC_REF_RESOLVERS); the referenced row is
  // created first, so it is pushed first.
  // NOTE: a tank's `liters` / `avgCostPerLiter` move by raw UPDATE on every
  // sale (no outbox event), so the pushed row's level is only as fresh as the
  // tank's last edit — the cloud derives live stock from TankEvent + Sale.
  FuelType,
  Tank,
};

/**
 * Cross-DB reference resolution for ingested rows. A station-owned entity may
 * reference ANOTHER synced entity, but the bigint FK (`clientId`) is per-DB and
 * meaningless in the cloud. The edge therefore carries the target's stable
 * `syncId` in a companion column; on ingest the cloud looks the target up by
 * that syncId (scoped to the station's branch) and stamps its LOCAL id into the
 * FK column. The referenced row is pushed BEFORE its referrer (outbox order:
 * client created before its vehicle), so it exists by the time we resolve — and
 * if it somehow doesn't, the referrer is rejected and re-pushed next cycle.
 */
export const SYNC_REF_RESOLVERS: Record<
  string,
  Array<{ syncIdField: string; fkField: string; target: EntityTarget<any> }>
> = {
  ClientVehicle: [{ syncIdField: 'clientSyncId', fkField: 'clientId', target: CorporateClient }],
  Tank: [{ syncIdField: 'fuelTypeSyncId', fkField: 'fuelTypeId', target: FuelType }],
  // A tank event names its tank by syncId; the cloud stamps ITS local tank id.
  TankEvent: [{ syncIdField: 'tankSyncId', fkField: 'tankId', target: Tank }],
  // A sale names its product and tank, a manual refuel its tank, the same way —
  // the CEO panel's per-tank stock joins them on the cloud's local tank id.
  Sale: [
    { syncIdField: 'fuelTypeSyncId', fkField: 'fuelTypeId', target: FuelType },
    { syncIdField: 'tankSyncId', fkField: 'tankId', target: Tank },
  ],
  ClientRefuel: [{ syncIdField: 'tankSyncId', fkField: 'tankId', target: Tank }],
};

export function refResolversFor(
  entityName: string,
): Array<{ syncIdField: string; fkField: string; target: EntityTarget<any> }> {
  return SYNC_REF_RESOLVERS[entityName] ?? [];
}

export function ingestTargetFor(entityName: string): EntityTarget<any> | null {
  return Object.prototype.hasOwnProperty.call(INGESTABLE, entityName)
    ? INGESTABLE[entityName]
    : null;
}

/**
 * STATIC allowlist of cloud-authoritative entities the edge pulls. Keyed by
 * class name. Keep in sync with @SyncOwned('cloud') — the station-owned rows
 * the cloud also writes to are the exceptions explained per entry below.
 *
 * NOTE — Settings (live price/config) is NOT in this map: it is not a BaseEntity
 * (no syncId; keyed per fillial). It syncs via a DEDICATED channel instead —
 * GET /sync/pull-settings + a field-merge by branch code that preserves the
 * edge-live fields. See SETTINGS_AUTHORITATIVE_FIELDS below.
 */
export const PULLABLE: Record<string, EntityTarget<any>> = {
  // ClientVehicle is STATION-owned (created on the edge, pushed up — see
  // INGESTABLE) and never pulled. Contract is cloud-authoritative.
  Contract,
  // CorporateClient is station-owned (pushed up), with ONE cloud-minted exception
  // — mirroring TankEvent below: the CEO panel inserts/edits a client as a PENDING
  // row (`pending = true`, `source = 'ceo'`) straight into corporate_clients. Only
  // those rows are pulled down (PULL_WHERE); the station adopts them
  // (ClientsService.adoptPending: clear pending, keep the edge-derived balances)
  // and the adopted row pushes back through the normal outbox → the cloud row
  // completes and drops out of the pull.
  CorporateClient,
  // TankEvent is station-owned (pushed up), with ONE cloud-minted exception: the
  // CEO panel inserts a delivery/storno as a PENDING row (`pending = true`,
  // level fields 0) straight into tank_events. Only those rows are pulled down
  // (PULL_WHERE); the station books them (TankService.completePending: level,
  // avg cost, before/after, pending=false) and the booked row pushes back
  // through the normal outbox → the cloud row completes, drops out of the pull.
  TankEvent,
  // A CEO ruling that one sale is excluded from the adjusted books. Purely
  // cloud→edge: the panel writes it, every station pulls its own branch's rows
  // and only READS them (to filter its accounting). Nothing is written back, so
  // unlike the two above there is no PULL_WHERE, no `pending`, no adopt scanner
  // — and deliberately NO PRESERVE_ON_PULL entry, so flipping `excluded` back
  // off re-applies on the next pull.
  SaleExclusion,
  // The owner's station rules (hide the 902 column, history search window) —
  // the same pure cloud→edge shape as SaleExclusion: the panel writes ONE row
  // per tenant (fillialId NULL → served to every branch), the station only
  // reads it (StationPolicyService). No PULL_WHERE, no `pending`, no
  // PRESERVE_ON_PULL, so switching a rule off re-applies on the next pull.
  StationPolicy,
  // Branch → CEO requests: station-owned and pushed up (INGESTABLE), but the
  // panel DECIDES on the cloud copy (status / reviewer / note). Unlike the
  // `pending` rows above the decision needs no station-side completion, so there
  // is no PULL_WHERE, no adopt scanner and nothing pushes back: every row of the
  // branch is served, and the engine writes only the cloud-owned columns onto
  // the edge copy while keeping them off the station's pushes
  // (CLOUD_OWNED_COLUMNS).
  StationRequest,
};

/**
 * Per-entity row filter for the pull channel — which rows of a PULLABLE entity
 * the cloud serves. Without one every row is served (cloud-authoritative
 * masters). TankEvent serves only the panel-minted pending rows: the rest of
 * the table is station-owned and already lives on the edge.
 */
export const PULL_WHERE: Record<string, Record<string, unknown>> = {
  TankEvent: { pending: true },
  // Only the CEO panel's pending clients pull down; the rest of corporate_clients
  // is station-owned and already lives on the edge.
  CorporateClient: { pending: true },
};

export function pullTargetFor(entityName: string): EntityTarget<any> | null {
  return Object.prototype.hasOwnProperty.call(PULLABLE, entityName)
    ? PULLABLE[entityName]
    : null;
}

export const PULLABLE_NAMES = Object.keys(PULLABLE);

/**
 * Columns that are EDGE-DERIVED and must NOT be clobbered when a cloud pull
 * updates an existing row (mixed-ownership entities). The pull field-merges:
 * master fields update, these survive. Balances are recomputed at the edge from
 * ClientPayment + ClientRefuel, so the cloud's copy is stale by design.
 */
export const PRESERVE_ON_PULL: Record<string, string[]> = {
  // A pending tank row the station has ALREADY booked (pending=false, level
  // fields set) may be served once more by the pull before the cloud ingests
  // the booked copy. Re-applying the cloud's stale values would flip it back to
  // pending → booked twice. So on an EXISTING local row a pull touches nothing
  // but the join keys: every business column (and the soft-delete marker of a
  // dropped row) is station-owned from the moment the row lands here.
  TankEvent: [
    'type', 'tankId', 'tankSyncId', 'tankName', 'fuelCode',
    'liters', 'litersBefore', 'litersAfter', 'litersPerKg', 'costAmount',
    'supplier', 'documentNumber', 'authorId', 'authorName', 'note', 'reversalOf',
    'pending', 'source', 'measuredLiters', 'deletedAt', 'createdAt', 'updatedAt', 'version',
  ],
  // A CEO-panel client pull carries the MASTER fields (name/inn/phone/contact/
  // address/active) — those MUST apply so a create/edit reaches the edge — but the
  // BALANCES are edge-derived (recomputed from refuels/payments), so the cloud's
  // stale copy must never overwrite them. `pending` is deliberately NOT preserved:
  // the pulled row lands pending=true so the scanner re-adopts it (clears it and
  // pushes back). createdAt/updatedAt/version/deletedAt are the edge row's own.
  CorporateClient: [
    'totalCharged', 'totalPaid', 'balanceDebt',
    'createdAt', 'updatedAt', 'version', 'deletedAt',
  ],
};

/**
 * Column ownership on a TWO-WAY row: an entity that is both INGESTABLE (the
 * station raises + pushes it) and PULLABLE (the cloud panel decides on it). The
 * columns listed here belong to the CLOUD; every other column belongs to the
 * station. The engine enforces the split in both directions, so neither side
 * can clobber the other's columns:
 *   ingest — these columns are dropped from the station's snapshot, together
 *            with the row clock (`updatedAt`/`version`): the cloud row keeps the
 *            cloud's own time, which is what the pull cursor orders by (a station
 *            clock running ahead would otherwise push the cursor into the future
 *            and hide the panel's next decision from that station);
 *   pull   — only these columns are written onto an existing edge row (the
 *            complement of this list is preserved; the edge keeps its own clock).
 */
export const CLOUD_OWNED_COLUMNS: Record<string, string[]> = {
  StationRequest: ['status', 'reviewedAt', 'reviewedById', 'reviewedByName', 'decisionNote'],
};

/**
 * How long a two-way row stays the STATION's to change: only while the cloud
 * copy still matches this. Once the panel has decided (StationRequest: `status`
 * has left `new`) the row is closed to the station — a late edit or cancel from
 * a station that had not pulled the decision yet (offline, or an edge from
 * before the pull existed) is acknowledged and ignored, so a decided request
 * never changes or disappears under the panel. The edge applies the same rule
 * locally as soon as it has pulled the decision (RequestsService).
 */
export const STATION_WRITABLE_WHILE: Record<string, Record<string, unknown>> = {
  StationRequest: { status: 'new' },
};

/** True when the cloud copy of a two-way row is closed to the station's pushes
 *  (see STATION_WRITABLE_WHILE). Always false for a plain station-owned entity. */
export function stationWriteClosed(entityName: string, cloudRow: Record<string, unknown>): boolean {
  const open = STATION_WRITABLE_WHILE[entityName];
  return !!open && Object.entries(open).some(([col, val]) => cloudRow[col] !== val);
}

/** Columns an ingest must NOT take from the station for this entity (see
 *  CLOUD_OWNED_COLUMNS). Empty for a plain station-owned entity. */
export function ingestDropColumnsFor(entityName: string): string[] {
  const owned = CLOUD_OWNED_COLUMNS[entityName];
  return owned ? [...owned, 'updatedAt', 'version'] : [];
}

/** Columns a pull must NOT write onto an EXISTING edge row for this entity: the
 *  explicit PRESERVE_ON_PULL list, or — for a two-way row — everything that is
 *  not cloud-owned. That includes the branch id: the row was born on this
 *  station, so its `fillialId` is the station's own, and a pull that could not
 *  resolve the local branch must never stamp the cloud's id space onto it. Only
 *  the join key `syncId` is rewritten. */
export function pullPreserveFor(entityName: string, columnNames: string[]): string[] {
  const explicit = PRESERVE_ON_PULL[entityName];
  if (explicit) return explicit;
  const owned = CLOUD_OWNED_COLUMNS[entityName];
  if (!owned) return [];
  const written = new Set([...owned, 'syncId']);
  return columnNames.filter((c) => !written.has(c));
}

/**
 * Settings is pulled via a DEDICATED channel (it is not a BaseEntity: no syncId,
 * keyed per fillial). Only these cloud-authoritative fields propagate to the
 * edge. The edge-OWNED fields are deliberately absent so a pull never clobbers
 * them: `pricePerLiter` (the operator sets the pump price LOCALLY at each station —
 * it must match the physical dispenser, so the cloud must not overwrite it),
 * `tankLiters` + `avgCostPerLiter` (derived from local tank events), and
 * `tankCapacityLiters` (the physical tank size the operator sets AT the station —
 * reported UP to the cloud via the heartbeat → StationStatus, never pushed down).
 * `id`/`fillialId` are also excluded (id spaces differ across DBs; the edge maps
 * by branch code).
 */
export const SETTINGS_AUTHORITATIVE_FIELDS = [
  'companyName',
  'currency',
  'minFillAmount',
  'minFillLiters',
  'maxFillLiters',
  'defaultLanguage',
  'defaultTheme',
  'shiftSchedule',
  'shiftAutoRotate',
  'dashboardColumnsPerRow',
  'fastLiters',
  'fastAmounts',
] as const;
