/**
 * Auto-Sbros (owner decision 2026-11-05): a fill left FINISHED on the tablo is saved
 * + Sbros'd by the station after `settings.autoSbrosMinutes` (1..60; 0 = off) — exactly the
 * bare «Saqlash va Sbros» an operator would press (ColumnsBusService.sbros with no patch:
 * the sale books with the order's staged tender / client / plate, or — a pult fill — as a
 * pult Sbros books it, through the one completed-handler every Sbros uses).
 *
 *   qualifies   a fill on the tablo, not pumping, that is either
 *               - a pult dose (owner Q1–Q3 2026-11-05, second round): the hybrid board tells
 *                 the dose the operator set on the pult (OPERATOR_DOSE state 'fill'); under
 *                 `autoSbrosDose`, once it reached that dose — the Dashboard's green-card
 *                 rule (a sum dose = the litres it buys at the settings price, floored to
 *                 0.01 L). A pult fill without a dose (no way to tell finished from stopped)
 *                 never; or
 *               - an ERP order — full-tank order: `autoSbrosFull` (a full tank and an operator
 *               stop look the same, so any stop counts); litre/sum dose: `autoSbrosDose` AND
 *               the dose reached its target (the dialog's rule, 0.005 L) — a dose stopped
 *               part-way stays resumable and is never touched. A staged split whose fixed
 *               part already covers what the fill books is refused by the dialog
 *               («bo'lish to'liq emas») — the operator settles it, never the station.
 *   nozzle      (Benzin, owner decision 2026-12-29) a pump that reports its nozzle (DART —
 *               driver.nozzleHung): an ERP order whose nozzle is back in its holder is over,
 *               full or cut short, and is saved at the next sweep — whatever the minutes and
 *               the two switches say. Only an open fill dialog (a fresh hold) defers it.
 *   clock       starts when a sweep first sees the fill qualify; restarts at every `hold()`
 *               (the fill dialog of that column is open: the operator may be switching
 *               card → debt or attaching a client). A reconnect / backend restart builds a
 *               fresh bus entry with no staged order (tender, client gone), so that fill no
 *               longer counts as an ERP order here and stays for the operator.
 *   last look   right before the wire: no sale booking in flight, no shift close running,
 *               no dose being typed on the pult (hybrid OPERATOR_DOSE 'entry'), still on the
 *               tablo, still not pumping, still the same kind of fill (pult / ERP).
 *   failure     one retry after 30 s, then an error log (→ Telegram) and the fill is left
 *               for the operator; the clock is forgotten once the fill leaves the tablo.
 *
 * Station only: the multi-tenant cloud has no pumps.
 */
import { Injectable, Logger, OnModuleDestroy, OnModuleInit, forwardRef, Inject } from '@nestjs/common';
import { TenantDb } from '../../../common/tenant/tenant-db';
import { AuditService } from '../../audit/audit.service';
import { runWithFillial } from '../../fillials/fillial-context';
import { SettingsService } from '../../settings/settings.service';
import { FuelColumn } from '../column.entity';
import { ColumnsBusService } from './columns-bus.service';

/** Same tolerance as the dialog's dose-complete check (the firmware works in 0.01 L steps). */
const DOSE_COMPLETE_EPSILON_L = 0.005;
const SWEEP_MS = 2_000;
/** An open fill dialog repeats its hold every 20 s; older than this = the dialog is closed. */
const HOLD_FRESH_MS = 25_000;
const RETRY_MS = 30_000;
const SETTINGS_TTL_MS = 30_000;

type Candidate = ReturnType<ColumnsBusService['autoSbrosCandidates']>[number];

interface Clock {
  since: number;
  driver: unknown;
  attempts: number;
  nextAt: number;
  gaveUp: boolean;
}

interface AutoSettings {
  at: number;
  minutes: number;
  full: boolean;
  dose: boolean;
  pricePerLiter: number;
}

@Injectable()
export class AutoSbrosService implements OnModuleInit, OnModuleDestroy {
  private readonly log = new Logger('AutoSbros');
  private readonly clocks = new Map<string, Clock>(); // bus dkey → clock
  private readonly holds = new Map<string, number>(); // columnId → last hold
  private readonly settingsCache = new Map<string, AutoSettings>(); // fillialId → settings
  private timer: NodeJS.Timeout | null = null;
  private running = false;
  /** Wall clock — replaced by the smoke test. */
  now = (): number => Date.now();

  constructor(
    private readonly bus: ColumnsBusService,
    @Inject(forwardRef(() => SettingsService))
    private readonly settings: SettingsService,
    private readonly audit: AuditService,
    private readonly tdb: TenantDb,
  ) {}

  onModuleInit(): void {
    if (this.tdb.multiTenant) return;
    this.timer = setInterval(() => void this.sweep().catch((e) => this.log.error(`sweep: ${e?.message ?? e}`)), SWEEP_MS);
    this.timer.unref?.();
  }

  onModuleDestroy(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** The fill dialog of `columnId` is open on a retained fill — its clock starts over. */
  hold(columnId: string): void {
    this.holds.set(String(columnId), this.now());
  }

  async sweep(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      const live = new Set<string>();
      for (const c of this.bus.autoSbrosCandidates()) {
        live.add(c.key);
        await this.check(c).catch((e) => this.log.error(`column ${c.columnNumber}: auto-Sbros check failed: ${e?.message ?? e}`));
      }
      for (const key of [...this.clocks.keys()]) if (!live.has(key)) this.clocks.delete(key);
    } finally {
      this.running = false;
    }
  }

  private async check(c: Candidate): Promise<void> {
    const d = c.driver;
    const pult = d.isPultFill;
    // Read fresh on every call: the pump moves on while this method awaits the DB.
    const finishedOnTablo = (): boolean => d.hasFillOnTablo && (d.liveState as string) !== 'filling' && d.isPultFill === pult;
    const pultDose = pult && d.operatorDose?.state === 'fill' ? d.operatorDose : null;
    const candidate = finishedOnTablo() && (pult ? !!pultDose : c.fullFill || (c.litersTarget ?? 0) > 0);
    if (!candidate) {
      this.clocks.delete(c.key);
      return;
    }
    const col = await this.tdb.repoSync(FuelColumn).findOne({ where: { id: c.columnId } });
    if (!col) {
      this.clocks.delete(c.key);
      return;
    }
    const s = await this.settingsFor(col.fillialId ?? null);
    const liters = Number(col.liveLiters) || 0;
    const target = pultDose
      ? pultDose.unit === 'liters'
        ? Number(pultDose.value)
        : s.pricePerLiter > 0
          ? Math.floor((Number(pultDose.value) / s.pricePerLiter) * 100) / 100
          : 0
      : Number(c.litersTarget);
    const qualifies = !pult && c.fullFill
      ? s.full
      : s.dose && target > 0 && liters >= target - DOSE_COMPLETE_EPSILON_L;
    // The dialog's split rule: the first tender(s) must leave a positive remainder of the
    // amount this fill books (liters × the order's price) — else the booking would collapse
    // the split to the first tender (reanchorSplitToTotal), a tender nobody chose.
    const head = (c.payments ?? []).slice(0, -1).reduce((sum, l) => sum + Math.max(0, Math.round(Number(l.amount) || 0)), 0);
    const splitFits = pult || (c.payments?.length ?? 0) < 2 || head < Math.round(liters * c.pricePerLiter);
    const hung = !pult && d.nozzleHung === true;
    if (!splitFits || !(hung || (s.minutes >= 1 && qualifies))) {
      this.clocks.delete(c.key);
      return;
    }
    const now = this.now();
    let clock = this.clocks.get(c.key);
    if (!clock || clock.driver !== d) {
      clock = { since: now, driver: d, attempts: 0, nextAt: 0, gaveUp: false };
      this.clocks.set(c.key, clock);
    }
    const heldAt = this.holds.get(c.columnId) ?? 0;
    if (heldAt > clock.since) clock.since = heldAt;
    if (clock.gaveUp || now < clock.nextAt) return;
    if (hung ? now - heldAt < HOLD_FRESH_MS : now - clock.since < s.minutes * 60_000) return;

    // Last look before anything goes to the pump.
    if (c.bookingInFlight || this.bus.shiftClosing || d.operatorDose?.state === 'entry' || !finishedOnTablo()) return;

    const order = pult ? 'pult-dose' : c.fullFill ? 'full' : 'dose';
    try {
      const r = await this.bus.sbros(c.columnId, undefined, hung ? {} : { autoMinutes: s.minutes });
      this.clocks.delete(c.key);
      if (!r.hadFill) {
        // The tablo was already clear when our Sbros landed — someone saved it first (a keypad Sbros).
        this.log.log(`column ${c.columnNumber}: auto-Sbros found the tablo already clear — nothing saved`);
        return;
      }
      this.log.log(
        `column ${c.columnNumber}: auto-Sbros ${hung ? 'on nozzle hang-up' : `after ${s.minutes} min`} — ${liters} L saved (${order} order)` +
          (r.recovered ? ' — the pump was running again (keypad Pusk), stopped first' : ''),
      );
      await this.audit
        .write({
          userId: null,
          username: 'system:auto-sbros',
          method: 'AUTO',
          path: `/api/columns/${c.columnId}/sbros`,
          durationMs: 0,
          payload: JSON.stringify({ columnNumber: c.columnNumber, liters, ...(hung ? { nozzleHung: true } : { minutes: s.minutes }), order, recovered: !!r.recovered }),
          resource: 'columns',
          action: 'auto-sbros',
        })
        .catch((e) => this.log.warn(`column ${c.columnNumber}: auto-Sbros audit row not written: ${e?.message ?? e}`));
    } catch (e: any) {
      clock.attempts++;
      if (clock.attempts >= 2) {
        clock.gaveUp = true;
        this.log.error(
          `column ${c.columnNumber}: auto-Sbros failed twice (${e?.message ?? e}) — the fill stays on the tablo for the operator to save`,
        );
      } else {
        clock.nextAt = now + RETRY_MS;
        this.log.warn(`column ${c.columnNumber}: auto-Sbros failed (${e?.message ?? e}) — one retry in 30 s`);
      }
    }
  }

  private async settingsFor(fillialId: string | null): Promise<AutoSettings> {
    const key = fillialId ?? '';
    const cached = this.settingsCache.get(key);
    if (cached && this.now() - cached.at < SETTINGS_TTL_MS) return cached;
    const s = await runWithFillial(fillialId, false, () => this.settings.get());
    const fresh: AutoSettings = {
      at: this.now(),
      minutes: Math.min(60, Math.max(0, Math.floor(Number(s?.autoSbrosMinutes) || 0))),
      full: s?.autoSbrosFull !== false,
      dose: s?.autoSbrosDose !== false,
      pricePerLiter: Math.round(Number(s?.pricePerLiter) || 0),
    };
    this.settingsCache.set(key, fresh);
    return fresh;
  }
}
