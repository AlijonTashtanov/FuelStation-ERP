/**
 * Board firmware updates — protocol v1.6 (hybrid docs/PROTOCOL-A5.md §19, the plan
 * docs/BOOTLOADER-PLAN.md §7).
 *
 * The release bundle (the Tauri app the OTA installs) carries one signed + encrypted `.pbfw`
 * per board chip under `<app>/resources/dongle-fw/`, next to this exe. After every backend
 * start — the post-OTA restart included — a sweep compares each connected board's HELLO (its
 * chip id, firmware version and cap bit 11 FW_UPDATE) with that catalog and, when a newer image
 * exists, stages it through the driver the moment the column is clean-idle with no sale booking
 * in flight: DETACH → BEGIN / CHUNK × n / END (the board verifies the signature) → APPLY → the
 * board resets, its boot installs the image (≈ 10 s), the port comes back and the normal
 * reconnect path re-attaches; the next sweep sees the new version and reads the boot's verdict.
 * One column at a time. A failure leaves the old firmware running (the boot never installs an
 * unverified image), is logged as an error (→ the Telegram relay) and is not retried on its own
 * until the next backend start — Settings keeps a manual "Yangilash" button. Boards without the
 * capability (a К ПК dongle, the F103 bridge) are never touched.
 *
 * v1.7 — the trial (BOOTLOADER-PLAN §13): the boot installs the new app with the previous one
 * backed up and gives it three starts to confirm itself (it does, ~ 2 s after USB is up). A board
 * that comes back with the OLD version is asked why: ROLLED_BACK = the new app never came up →
 * `failed` (→ Telegram), and that version is not offered to that board again on its own until
 * the next backend start; BACKUP_DIRTY = the board dropped the image before installing → staged
 * again at the next idle. The station never stops working either way.
 */
import { BadRequestException, Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { existsSync, readdirSync, readFileSync, statSync } from 'fs';
import * as path from 'path';
import { TenantDb } from '../../../common/tenant/tenant-db';
import { RealtimeGateway } from '../../realtime/realtime.gateway';
import { fwVersionText } from '../pump/dongle/dongle-pump-driver';
import { FwupErr, Result } from '../pump/dongle/frame';
import { BOOT_RESULT, parsePbfw, PbfwHeader, PBFW_TRIAL_MAX } from '../pump/dongle/pbfw';
import { FwStatus } from '../pump/pump-events';
import { ColumnsBusService } from '../serial/columns-bus.service';

export interface CatalogEntry extends PbfwHeader {
  file: string;
  size: number;
}

export type FwState =
  | 'unsupported' // the board has no boot / no staging (К ПК dongle, F103, F401xB)
  | 'none' // nothing newer in the catalog
  | 'available' // a newer image is in the catalog; the sweep stages it at the next clean idle
  | 'updating' // being staged right now
  | 'restarting' // applied; waiting for the board to come back with the new version
  | 'installed' // came back with the new version (bootResult tells how)
  | 'failed'; // refused or lost; the old firmware runs; manual retry or the next backend start

export interface ColumnFwState {
  columnId: string;
  columnNumber: number;
  connected: boolean;
  chip: number | null;
  chipName: string | null;
  current: string | null;
  available: string | null;
  state: FwState;
  progress: number | null; // 0..100 while updating
  error: string | null;
  bootResult: string | null;
  /** v1.7: the version this board refuses — it rolled it back earlier and its record remembers (never offered; a newer release is needed). */
  refuses: string | null;
  at: string | null; // the last state change
}

const SWEEP_MS = 10_000;
const RESTART_GRACE_MS = 90_000;
const CONFIRM_RECHECK_MS = 5_000; // a new app confirms itself ~ 2 s after USB is up: read the verdict once more
const IMAGE_DIR = 'dongle-fw';

interface PendingTarget {
  bcd: number;
  at: number;
  diagnosing?: boolean; // the board came back with another version and the boot's verdict is being read
}

@Injectable()
export class DongleFirmwareService implements OnModuleInit, OnModuleDestroy {
  private readonly log = new Logger('DongleFirmware');
  private catalog = new Map<number, CatalogEntry>(); // chip id → the newest image
  private dir: string | null = null;
  private readonly states = new Map<string, ColumnFwState>();
  private readonly pendingTarget = new Map<string, PendingTarget>(); // columnId → what was applied
  // columnId → the version the board itself refuses (its app record's rolled-back marker, read from
  // UPDATE_STATUS; 0 = none). Absent = not read yet for this connection: nothing is offered until it is.
  private readonly markers = new Map<string, number>();
  private readonly probing = new Set<string>();
  private busy: string | null = null; // the column being staged
  private timer: NodeJS.Timeout | null = null;

  constructor(
    private readonly bus: ColumnsBusService,
    private readonly realtime: RealtimeGateway,
    private readonly tdb: TenantDb,
  ) {}

  onModuleInit(): void {
    // A station matter: the cloud (multi-tenant) has no drivers and no tenant context for a timer.
    if (this.tdb.multiTenant) return;
    this.loadCatalog();
    this.timer = setInterval(() => void this.sweep().catch((e) => this.log.error(`sweep: ${e?.message ?? e}`)), SWEEP_MS);
    this.timer.unref?.();
  }

  onModuleDestroy(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** Where the images live: next to the exe (the Tauri resources dir) or under the working
   *  directory (the edge data dir / a dev checkout). The first folder that exists wins. */
  static imageDirs(): string[] {
    return [path.join(path.dirname(process.execPath), IMAGE_DIR), path.join(process.cwd(), IMAGE_DIR)];
  }

  loadCatalog(): void {
    this.catalog = new Map();
    this.dir = DongleFirmwareService.imageDirs().find((d) => existsSync(d)) ?? null;
    if (!this.dir) {
      this.log.log(`no ${IMAGE_DIR}/ folder (${DongleFirmwareService.imageDirs().join(' | ')}) — board firmware updates off`);
      return;
    }
    for (const name of readdirSync(this.dir)) {
      if (!name.toLowerCase().endsWith('.pbfw')) continue;
      const file = path.join(this.dir, name);
      try {
        const hdr = parsePbfw(readFileSync(file));
        if (!hdr) {
          this.log.warn(`${name}: not a .pbfw image — ignored`);
          continue;
        }
        const prev = this.catalog.get(hdr.chip);
        if (!prev || hdr.fwVersionBcd > prev.fwVersionBcd) this.catalog.set(hdr.chip, { ...hdr, file, size: statSync(file).size });
      } catch (e: any) {
        this.log.warn(`${name}: ${e?.message ?? e} — ignored`);
      }
    }
    const list = [...this.catalog.values()].map((c) => `${c.chipName} ${c.fwVersion} (${path.basename(c.file)})`);
    this.log.log(`board firmware catalog in ${this.dir}: ${list.length ? list.join(', ') : 'empty'}`);
  }

  /** For Settings: the catalog and every column's state. */
  snapshot(): { dir: string | null; catalog: Array<Omit<CatalogEntry, 'file'> & { file: string }>; columns: ColumnFwState[] } {
    this.refreshStates();
    return {
      dir: this.dir,
      catalog: [...this.catalog.values()].map((c) => ({ ...c, file: path.basename(c.file) })),
      columns: [...this.states.values()].sort((a, b) => a.columnNumber - b.columnNumber),
    };
  }

  /** The manual button: stage now, or say why not. */
  async update(columnId: string): Promise<ColumnFwState> {
    this.refreshStates();
    const st = this.states.get(columnId);
    if (!st || !st.connected) throw new BadRequestException('column_not_connected');
    if (st.state === 'unsupported') throw new BadRequestException('fw_update_unsupported');
    if (st.state === 'updating' || st.state === 'restarting' || this.busy) throw new BadRequestException('fw_update_busy');
    const entry = st.chip != null ? this.catalog.get(st.chip) : undefined;
    if (!entry) throw new BadRequestException('fw_update_no_image');
    if (this.markers.get(columnId) === entry.fwVersionBcd) throw new BadRequestException('fw_update_refused_by_board');
    const target = this.bus.firmwareTargets().find((t) => t.columnId === columnId);
    if (!target?.idle) throw new BadRequestException('column_not_idle');
    await this.run(columnId, entry, true);
    return this.states.get(columnId)!;
  }

  // ── the sweep ────────────────────────────────────────────────────────────────

  private refreshStates(): void {
    const seen = new Set<string>();
    for (const t of this.bus.firmwareTargets()) {
      seen.add(t.columnId);
      const st = this.states.get(t.columnId) ?? this.blank(t.columnId, t.columnNumber);
      this.states.set(t.columnId, st);
      st.columnNumber = t.columnNumber;
      st.connected = !!t.info;
      if (!t.info) {
        this.markers.delete(t.columnId); // a new connection reads the board's record again
        continue;
      }
      st.chip = t.info.board;
      st.chipName = this.catalog.get(t.info.board)?.chipName ?? st.chipName;
      st.current = fwVersionText(t.info.fwVer);
      const entry = this.catalog.get(t.info.board);
      st.available = entry?.fwVersion ?? null;
      if (!t.supported) {
        this.set(st, 'unsupported');
        continue;
      }
      if (st.state === 'updating') continue;
      const pending = this.pendingTarget.get(t.columnId);
      if (st.state === 'restarting' && pending) {
        if (t.info.fwVer === pending.bcd) {
          this.pendingTarget.delete(t.columnId);
          this.set(st, 'installed');
          this.log.log(`column ${t.columnNumber}: board firmware ${st.current} installed — on trial until it confirms itself`);
          void this.readBootResult(t.columnId, st);
        } else {
          // Back with another version: the boot's verdict says why (rolled back? dropped before installing?).
          if (!pending.diagnosing) {
            pending.diagnosing = true;
            void this.diagnoseComeback(t.columnId, st, pending);
          }
          if (Date.now() - pending.at > RESTART_GRACE_MS) {
            this.pendingTarget.delete(t.columnId);
            st.error = `came back with ${st.current}, not ${fwVersionText(pending.bcd)}`;
            this.set(st, 'failed');
            this.log.error(`column ${t.columnNumber}: board firmware update failed — ${st.error}`);
            void this.readBootResult(t.columnId, st);
          }
        }
        continue;
      }
      // v1.7: the board's own record names the version it rolled back (UPDATE_STATUS rolledBackVer). It is
      // read once per connection BEFORE anything is offered, so that version is never staged again.
      const marker = this.markers.get(t.columnId);
      if (marker === undefined) {
        void this.probeMarker(t.columnId);
        continue;
      }
      st.refuses = marker ? fwVersionText(marker) : null;
      const newer = !!entry && entry.fwVersionBcd > t.info.fwVer && entry.fwVersionBcd !== marker;
      if (!newer) {
        if (st.state !== 'installed' && st.state !== 'failed') this.set(st, 'none');
        continue;
      }
      if (st.state !== 'failed' && st.state !== 'available') this.set(st, 'available');
    }
    for (const id of this.states.keys()) {
      if (seen.has(id)) continue;
      this.states.get(id)!.connected = false;
      this.markers.delete(id);
    }
  }

  /** Read the board's UPDATE_STATUS once per connection: its rolled-back marker decides what may be offered. */
  private async probeMarker(columnId: string): Promise<void> {
    if (this.probing.has(columnId)) return;
    this.probing.add(columnId);
    try {
      const s = await this.bus.firmwareStatus(columnId);
      if (s) this.noteStatus(columnId, s);
    } catch {
      /* unknown stays unknown: again at the next sweep */
    } finally {
      this.probing.delete(columnId);
    }
  }

  /** Every STATUS read updates what the board refuses (the one source of truth is the board's record). */
  private noteStatus(columnId: string, s: FwStatus): void {
    this.markers.set(columnId, s.rolledBackBcd);
    const st = this.states.get(columnId);
    if (st) st.refuses = s.rolledBackBcd ? fwVersionText(s.rolledBackBcd) : null;
  }

  private async sweep(): Promise<void> {
    if (!this.catalog.size) return;
    this.refreshStates();
    if (this.busy) return;
    for (const t of this.bus.firmwareTargets()) {
      const st = this.states.get(t.columnId);
      if (!st || st.state !== 'available' || !t.info || !t.idle) continue;
      const entry = this.catalog.get(t.info.board);
      if (!entry) continue;
      await this.run(t.columnId, entry, false);
      return; // one board per sweep
    }
  }

  private async run(columnId: string, entry: CatalogEntry, manual: boolean): Promise<void> {
    const st = this.states.get(columnId)!;
    this.busy = columnId;
    st.error = null;
    st.bootResult = null;
    st.progress = 0;
    this.set(st, 'updating');
    this.log.log(`column ${st.columnNumber}: board firmware ${st.current} → ${entry.fwVersion} (${manual ? 'manual' : 'automatic'}, ${path.basename(entry.file)})`);
    try {
      const image = readFileSync(entry.file);
      const r = await this.bus.updateFirmware(columnId, image, (p) => {
        st.progress = Math.round((p.sent / p.total) * 100);
      });
      if (r.ok) {
        this.pendingTarget.set(columnId, { bcd: entry.fwVersionBcd, at: Date.now() });
        this.markers.delete(columnId); // the board restarts into another app: its record is read again
        st.progress = 100;
        this.set(st, 'restarting');
      } else if (r.step === 'begin' && r.resultCode === Result.ERR_BUSY) {
        // BUSY at BEGIN: still on trial from the previous update (it confirms itself seconds after USB is
        // up), or a face owns the column right now — either way: again at the next sweep.
        this.set(st, 'available');
        this.log.warn(`column ${st.columnNumber}: board firmware update postponed — the board is busy (on trial or in use): ${r.error}`);
      } else if (r.step === 'begin' && r.errCode === FwupErr.ROLLED_BACK) {
        // The board's own record remembers the version it rolled back and refuses it before erasing anything (v1.7).
        this.markers.set(columnId, entry.fwVersionBcd);
        st.refuses = entry.fwVersion;
        st.error = `refused by the board: ${entry.fwVersion} was rolled back on it earlier — a newer release is needed`;
        this.set(st, 'failed');
        this.log.error(`column ${st.columnNumber}: board firmware update refused — ${st.error} (the board keeps ${st.current})`);
      } else {
        st.error = `${r.step}: ${r.error}`;
        this.set(st, 'failed');
        this.log.error(`column ${st.columnNumber}: board firmware update refused — ${st.error} (the board keeps ${st.current})`);
      }
    } catch (e: any) {
      st.error = e?.message ?? String(e);
      this.set(st, 'failed');
      this.log.error(`column ${st.columnNumber}: board firmware update failed — ${st.error}`);
    } finally {
      this.busy = null;
    }
  }

  private async readBootResult(columnId: string, st: ColumnFwState, again = true): Promise<void> {
    try {
      const s = await this.bus.firmwareStatus(columnId);
      if (!s) return;
      this.noteStatus(columnId, s);
      st.bootResult =
        s.trial === 2 ? `${s.bootResultName} · confirmed` : s.trial === 1 ? `${s.bootResultName} · trial ${s.attempt}/${PBFW_TRIAL_MAX}` : s.bootResultName;
      this.log.log(`column ${st.columnNumber}: boot result ${st.bootResult} (${s.fromVersion ?? '?'} → ${s.toVersion ?? '?'}, boot v${s.bootVersion})`);
      this.emit(st);
      // On trial: the app confirms itself ~ 2 s after USB came up — read the verdict once more a little later.
      if (s.trial === 1 && again) setTimeout(() => void this.readBootResult(columnId, st, false), CONFIRM_RECHECK_MS).unref?.();
    } catch {
      /* the status is informational */
    }
  }

  /** The board came back from an update with a version other than the one applied: the boot's
   *  verdict says what happened. ROLLED_BACK → the new app never confirmed itself in its three
   *  starts: `failed` (→ Telegram) and that version is not offered to this board again on its own;
   *  BACKUP_DIRTY → the board dropped the image before installing (its backup half was not
   *  clean): stage it again. Anything else: the grace timer decides. */
  private async diagnoseComeback(columnId: string, st: ColumnFwState, pending: PendingTarget): Promise<void> {
    let s: FwStatus | null = null;
    try {
      s = await this.bus.firmwareStatus(columnId);
    } catch {
      s = null;
    }
    if (!this.pendingTarget.has(columnId)) return;
    if (!s) {
      pending.diagnosing = false; // no answer yet: ask again at the next refresh
      return;
    }
    st.bootResult = s.bootResultName;
    this.noteStatus(columnId, s);
    if (s.bootResult === BOOT_RESULT.ROLLED_BACK) {
      this.pendingTarget.delete(columnId);
      this.markers.set(columnId, pending.bcd); // what the record says from now on, whatever this STATUS carried
      st.refuses = fwVersionText(pending.bcd);
      st.error = `rolled back by the boot: ${fwVersionText(pending.bcd)} did not come up in ${PBFW_TRIAL_MAX} starts, ${s.toVersion ?? st.current} restored`;
      this.set(st, 'failed');
      this.log.error(`column ${st.columnNumber}: board firmware update failed — ${st.error}; the board refuses that version from now on (a newer release is needed)`);
    } else if (s.bootResult === BOOT_RESULT.REFUSED_ROLLED_BACK) {
      // The boot's own backstop: the staged version is the one this board rolled back earlier.
      this.pendingTarget.delete(columnId);
      this.markers.set(columnId, pending.bcd);
      st.refuses = fwVersionText(pending.bcd);
      st.error = `refused by the boot: ${fwVersionText(pending.bcd)} was rolled back on this board earlier — a newer release is needed`;
      this.set(st, 'failed');
      this.log.error(`column ${st.columnNumber}: board firmware update refused — ${st.error}`);
    } else if (s.bootResult === BOOT_RESULT.BACKUP_DIRTY) {
      this.pendingTarget.delete(columnId);
      this.set(st, 'available');
      this.log.warn(`column ${st.columnNumber}: the board dropped the staged image before installing (its backup half was not clean) — staging again at the next idle`);
    }
  }

  private blank(columnId: string, columnNumber: number): ColumnFwState {
    return {
      columnId,
      columnNumber,
      connected: false,
      chip: null,
      chipName: null,
      current: null,
      available: null,
      state: 'none',
      progress: null,
      error: null,
      bootResult: null,
      refuses: null,
      at: null,
    };
  }

  private set(st: ColumnFwState, state: FwState): void {
    if (st.state === state) return;
    st.state = state;
    st.at = new Date().toISOString();
    if (state !== 'updating') st.progress = null;
    this.emit(st);
  }

  private emit(st: ColumnFwState): void {
    try {
      this.realtime.emitColumn(st.columnId, 'firmware', st);
    } catch {
      /* no room / no clients */
    }
  }
}
