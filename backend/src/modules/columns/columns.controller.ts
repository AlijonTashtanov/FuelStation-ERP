import { BadRequestException, NotFoundException, Body, Controller, Delete, forwardRef, Get, Inject, Param, Patch, Post, Query, UseGuards } from '@nestjs/common';
import { FuelService } from '../fuel/fuel.service';
import { JwtAuthGuard } from '../../common/guards/jwt-auth.guard';
import { PermissionsGuard } from '../../common/guards/permissions.guard';
import { RequirePermissions } from '../../common/decorators/permissions.decorator';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { ColumnsService } from './columns.service';
import type { FuelColumn } from './column.entity';
import { ColumnsBusService, type PortTarget } from './serial/columns-bus.service';
import { AutoSbrosService } from './serial/auto-sbros.service';
import { ButtonModeDto, CreateColumnDto, SbrosDto, StartFillingDto, UpdateColumnDto } from './dto/column.dto';

/** Benzin ERP: a DART port is shared by several nozzles, so port-level
 *  maintenance calls also say which address they mean (1..32). */
function portTarget(protocol?: string, deviceAddress?: number): PortTarget | undefined {
  if (protocol !== 'dart') return undefined;
  const address = Number(deviceAddress);
  return { protocol: 'dart', address: Number.isInteger(address) && address >= 1 && address <= 32 ? address : 1 };
}

@Controller('columns')
@UseGuards(JwtAuthGuard, PermissionsGuard)
export class ColumnsController {
  constructor(
    private readonly svc: ColumnsService,
    private readonly bus: ColumnsBusService,
    private readonly autoSbros: AutoSbrosService,
    @Inject(forwardRef(() => FuelService))
    private readonly fuel: FuelService,
  ) {}

  @Get()
  @RequirePermissions('columns.read')
  async list() {
    const cols = await this.svc.list();
    // Annotate each column with its active fill ORDER (target dose) so the
    // dashboard card can show "ordered 10 L · summa" (or "To'liq quyish") while
    // the FillingOrderModal is closed. The order lives in the bus (in-memory,
    // per active driver) and is cleared at Sbros.
    const orders = this.bus.listOrders();
    // Local-button mode (111/222/333) the pump last reported — Columns page row.
    const buttonModes = this.bus.listButtonModes();
    // Protocol v1.3: the dose the operator set on the pult / the TRK (a separate field,
    // never the ERP order above) and whether this column's device can take a sum dose.
    const doses = this.bus.listDoseFeatures();
    // Benzin ERP: label each nozzle with its product and the price it sells at,
    // so the dashboard card / fill dialog never need a second lookup. null
    // price = no product configured → the client falls back to /settings/price.
    const fuelById = new Map((await this.fuel.listTypes()).map((f) => [String(f.id), f]));
    return cols.map((c) => {
      const o = orders[c.id];
      const ft = c.fuelTypeId != null ? fuelById.get(String(c.fuelTypeId)) : undefined;
      return {
        ...c,
        fuelCode: ft?.code ?? null,
        fuelName: ft?.name ?? null,
        fuelColor: ft?.color ?? null,
        pricePerLiter: ft ? Number(ft.pricePerLiter) : null,
        orderLiters: o?.litersTarget ?? null,
        orderAmount: o?.amount ?? null,
        orderFull: o?.fullFill ?? false,
        doseArmed: o?.doseArmed ?? false,
        buttonMode: buttonModes[c.id]?.mode ?? null,
        // false only for a live column whose dongle firmware predates the command (< 0.04)
        buttonModeSupported: buttonModes[c.id]?.supported ?? true,
        pultDose: doses[c.id]?.operatorDose ?? null,
        // DART, terminalFill off: the nozzle is lifted and no ERP order stands.
        needsOrder: doses[c.id]?.needsOrder ?? false,
        // The last fill the station booked by itself — stays on the card until cleared.
        lastFill: doses[c.id]?.lastFill ?? null,
        sumDoseSupported: doses[c.id]?.sumDoseSupported ?? false,
        // v1.5: the pult's 901 (shift litres) — only a device with the capability (hybrid pult bridge);
        // the last value read, null = not read since the last fill / connect (Columns page «Ko'rish»).
        shiftCounterSupported: doses[c.id]?.shiftCounterSupported ?? false,
        shiftCounter: doses[c.id]?.shiftCounter ?? null,
      };
    });
  }

  /** Per-column pump-price vs settings — for the dashboard's persistent price-drift
   *  banner/popup (so a mismatch is visible on load, not only via the one-shot
   *  socket event the operator may miss). */
  @Get('price-status')
  @RequirePermissions('columns.read')
  priceStatus() {
    return this.bus.priceStatus();
  }

  /** Available serial ports for the column setup dropdown — from the current
   *  branch's station agent if it's online, else this backend host's ports.
   *  The branch comes from the session (no manual input). */
  @Get('ports')
  @RequirePermissions('columns.write')
  ports(@CurrentUser('fillialId') fillialId?: string) {
    return this.bus.listPorts(fillialId || null);
  }

  /** Pult counters per column — 901 (shift volume) and 902 (lifetime volume),
   *  read live from each pump's counter registers. Reads are
   *  skipped on columns currently filling (vendor-warned display reset). */
  @Get('counters')
  @RequirePermissions('columns.read')
  counters() {
    return this.bus.readCountersAll();
  }

  /** Single-column pult 902 (lifetime L) — the dashboard card / fill modal fetch
   *  this ONCE when the column is at clean idle (no polling). Skipped/error while
   *  filling or disconnected, so the UI keeps its last value. */
  @Get(':id/counter')
  @RequirePermissions('columns.read')
  counterOne(@Param('id') id: string) {
    return this.bus.readCounterOne(id);
  }

  /** v1.5 — the pult's 901 (shift litres) read on request (Columns page «Ko'rish»); hybrid boards only. */
  @Get(':id/shift-counter')
  @RequirePermissions('columns.read')
  shiftCounter(@Param('id') id: string) {
    return this.bus.readShiftCounter(id);
  }

  /** v1.5 — the pult's 901 → 0 (Columns page, after the operator's confirm); hybrid boards only. */
  @Post(':id/reset-shift-counter')
  @RequirePermissions('columns.write')
  resetShiftCounter(@Param('id') id: string) {
    return this.bus.resetShiftCounter(id);
  }

  /** Admin-triggered wire-gap reconciliation. Reads each connected column's
   *  lifetime counter and compares to the last saved baseline; positive deltas
   *  (capped at the sanity threshold) become `Sale(reason='wire_gap')` rows on
   *  the current open shift. Returns a per-column outcome so admin can verify.
   *  NOT auto-called on connect anymore (firmware quirks produced phantom 250+ L
   *  gaps); admin runs this manually when they want to check. */
  @Post('reconcile-counters')
  @RequirePermissions('columns.write')
  reconcileCounters() {
    return this.bus.reconcileWireGapAll();
  }

  /** Read-only diagnostic — wire counter vs persisted baseline, per column.
   *  Creates NO Sales and updates NO baselines; pure inspection for the admin
   *  UI's "Counter farqini tekshirish" modal. */
  @Get('counter-preview')
  @RequirePermissions('columns.read')
  counterPreview() {
    return this.bus.previewCounters();
  }

  /** DIAGNOSTIC: dump every counter register raw
   *  for one column, to identify which register (if any) carries the pult's 901
   *  shift counter. Read-only; compare the result to the physical pult display. */
  @Get(':id/counter-registers')
  @RequirePermissions('columns.read')
  counterRegisters(@Param('id') id: string) {
    return this.bus.readCounterRegisters(id);
  }

  /** Device-event journal (board-swap / counter-drop / tank-mismatch alerts). */
  @Get('device-events')
  @RequirePermissions('columns.read')
  deviceEvents(
    @Query('columnId') columnId?: string,
    @Query('unresolvedOnly') unresolvedOnly?: string,
  ) {
    return this.bus.listDeviceEvents({
      columnId,
      unresolvedOnly: unresolvedOnly === 'true' || unresolvedOnly === '1',
    });
  }

  /** Mark a device event reviewed/resolved (admin). */
  @Post('device-events/:id/resolve')
  @RequirePermissions('columns.write')
  resolveDeviceEvent(
    @Param('id') id: string,
    @CurrentUser('id') userId: string,
    @CurrentUser('fullName') userName: string,
    @Body('note') note?: string,
  ) {
    return this.bus.resolveDeviceEvent(id, userId, userName, note);
  }

  /** Record a LEGITIMATE board replacement — re-baselines the 902 anchors and
   *  resolves any open counter-drop, so an authorised swap isn't flagged. */
  @Post(':id/replace-board')
  @RequirePermissions('columns.write')
  replaceBoard(
    @Param('id') id: string,
    @Body() dto: { serialNumber?: string; firmwareVersion?: string; deviceSealNo?: string; note?: string },
    @CurrentUser('id') userId: string,
    @CurrentUser('fullName') userName: string,
  ) {
    return this.bus.replaceBoard(id, dto, userId, userName);
  }

  /** Persist a batch of (columnId, baseline) pairs as the new
   *  `lastLifetimeCounterL`. Called from the Counter-Preview modal's "Save
   *  current as baseline" button after the admin verifies the diff. */
  @Post('save-baselines')
  @RequirePermissions('columns.write')
  saveBaselines(@Body() body: { items: { columnId: string; value: number }[] }) {
    return this.bus.saveBaselines(body?.items ?? []);
  }

  /** Probe a COM port with a "current state" command to see if a pump replies. */
  @Post('test-connection')
  @RequirePermissions('columns.write')
  testConnection(
    @Body('comPort') comPort: string,
    @Body('protocol') protocol?: string,
    @Body('deviceAddress') deviceAddress?: number,
  ) {
    return this.bus.testConnection(comPort, portTarget(protocol, deviceAddress));
  }

  /** Benzin ERP: look for DART pumps on a shared port at the addresses NO active row uses. */
  @Post('scan-dart')
  @RequirePermissions('columns.write')
  scanDart(@Body('comPort') comPort: string) {
    return this.bus.scanDartAddresses(comPort);
  }

  /** Diagnostic HARD RESET by COM port — the edit-modal «Sbros» button. Works on
   *  the selected port (like test-connection), whether or not the column's
   *  persistent driver is open. A pure hardware reset when the port is idle;
   *  settles any fill on the tablo only when a live column already holds it. */
  @Post('hard-reset')
  @RequirePermissions('columns.write')
  hardReset(
    @Body('comPort') comPort: string,
    @Body('protocol') protocol?: string,
    @Body('deviceAddress') deviceAddress?: number,
  ) {
    return this.bus.sbrosViaPort(comPort, portTarget(protocol, deviceAddress));
  }

  /** Columns page 111/222/333 modal pre-flight (the idle validation before its
   *  confirm popup): connected / strict clean idle / current local-button mode,
   *  from the live driver — no wire traffic. */
  @Get(':id/button-mode')
  @RequirePermissions('columns.read')
  buttonModeStatus(@Param('id') id: string) {
    return this.bus.buttonModeStatus(id);
  }

  /** Set the column's local-button mode — the pult's 111/222/333 over the wire.
   *  Clean idle only, re-checked on the wire; see ColumnsBusService.setButtonMode. */
  @Post(':id/button-mode')
  @RequirePermissions('columns.write')
  setButtonMode(@Param('id') id: string, @Body() dto: ButtonModeDto) {
    return this.bus.setButtonMode(id, dto.mode);
  }

  @Post()
  @RequirePermissions('columns.write')
  create(@Body() dto: CreateColumnDto) {
    return this.svc.create(dto);
  }

  @Patch(':id')
  @RequirePermissions('columns.write')
  async update(
    @Param('id') id: string,
    @Body() { otherNozzle, ...dto }: UpdateColumnDto,
    @CurrentUser('id') userId: string,
    @CurrentUser('fullName') userName: string,
  ) {
    // What the open driver was built from. A change of any of these needs a new
    // driver; anything else (name, tank, the terminal lock) leaves the live one alone.
    const link = (c: FuelColumn | null) =>
      JSON.stringify([c?.comPort ?? '', Number(c?.baudRate), Number(c?.deviceAddress), c?.protocol ?? null, c?.fuelTypeId != null ? String(c.fuelTypeId) : null]);
    const current = await this.svc.get(id);
    const before = link(current);
    const next = { ...current, ...Object.fromEntries(Object.entries(dto).filter(([, v]) => v !== undefined)) } as FuelColumn;
    if (link(next) !== before && this.bus.hasUnfinishedFill(id)) throw new BadRequestException('column_not_idle');
    if (otherNozzle && this.bus.saleBookingInFlight(id)) throw new BadRequestException('column_not_idle');
    const updated = await this.svc.update(id, dto);
    if (!updated.active || link(updated) !== before) await this.bus.closeColumn(id);
    if (otherNozzle && current) await this.bus.startCounterAnew(current, updated, { id: userId, name: userName });
    // A silent pump is no failed save: the row is stored, the sweep keeps trying, the
    // card says «not connected» (openColumn has logged the reason).
    if (updated.active) await this.bus.openColumn(updated).catch(() => undefined);
    // openColumn leaves a live column as it is — hand it the lock.
    if (dto.terminalFill !== undefined) this.bus.setTerminalFill(id, updated.terminalFill);
    return updated;
  }

  @Delete(':id')
  @RequirePermissions('columns.delete')
  async remove(@Param('id') id: string) {
    await this.bus.closeColumn(id);
    return this.svc.remove(id);
  }

  @Post(':id/start-fill')
  @RequirePermissions('sales.write')
  start(
    @Param('id') columnId: string,
    @Body() dto: StartFillingDto,
    @CurrentUser('id') operatorId: string,
    @CurrentUser('fullName') operatorName: string,
  ) {
    return this.bus.startFilling({
      columnId,
      operatorId,
      operatorName,
      amount: dto.amountTarget,
      liters: dto.litersTarget,
      clientId: dto.clientId ?? null,
      vehiclePlate: dto.vehiclePlate ?? null,
      paymentMethod: dto.paymentMethod ?? 'cash',
      payments: dto.payments ?? null,
      shiftId: dto.shiftId ?? null,
      sumDose: dto.sumDose === true,
    });
  }

  /** Live «limit yukla» — preview-arm a dose by liters so the pump tablo shows
   *  the preset as the operator types in the fill modal (no fill started). */
  @Post(':id/load-litr')
  @RequirePermissions('sales.write')
  loadLitr(@Param('id') columnId: string, @Body() body: { liters: number }) {
    return this.bus.previewLoad(columnId, body?.liters);
  }

  /** The same live preview for a typed SUM (protocol v1.3): a sum dose on the pump
   *  when the station enabled it and the column can, else the litres it buys. */
  @Post(':id/load-sum')
  @RequirePermissions('sales.write')
  loadSum(@Param('id') columnId: string, @Body() body: { amount: number }) {
    return this.bus.previewLoadAmount(columnId, body?.amount);
  }

  /** Clear a preview-armed dose (НАБОР exit / «to'liq quyish» toggle). */
  @Post(':id/clear-load')
  @RequirePermissions('sales.write')
  clearLoad(@Param('id') columnId: string) {
    return this.bus.clearLoad(columnId);
  }

  @Post(':id/stop-fill')
  @RequirePermissions('sales.write')
  stop(@Param('id') columnId: string) {
    return this.bus.stopFilling(columnId);
  }

  @Post(':id/resume-fill')
  @RequirePermissions('sales.write')
  resume(@Param('id') columnId: string) {
    return this.bus.resumeFilling(columnId);
  }

  /** The fill dialog is open on this column's finished fill (sent every 20 s): the
   *  auto-Sbros clock starts over, so it never saves under an operator who is still
   *  choosing the tender / client. Not audited (AuditInterceptor skips it). */
  @Post(':id/auto-sbros-hold')
  @RequirePermissions('sales.write')
  autoSbrosHold(@Param('id') columnId: string) {
    this.autoSbros.hold(columnId);
    return { ok: true };
  }

  @Post(':id/sbros')
  @RequirePermissions('sales.write')
  sbros(@Param('id') columnId: string, @Body() dto: SbrosDto) {
    return this.bus.sbros(columnId, {
      paymentMethod: dto.paymentMethod,
      clientId: dto.clientId ?? undefined,
      vehiclePlate: dto.vehiclePlate ?? undefined,
      payments: dto.payments ?? undefined,
    });
  }

  /** The card's «Sbros» on a fill that is already booked: takes the figures off the card. */
  @Post(':id/clear-last-fill')
  @RequirePermissions('sales.write')
  async clearLastFill(@Param('id') columnId: string) {
    if (!(await this.svc.get(columnId))) throw new NotFoundException();
    this.bus.setLastFill(columnId, null);
    return { ok: true };
  }

  @Get(':id/active-fill')
  @RequirePermissions('columns.read')
  activeFill(@Param('id') columnId: string) {
    return this.bus.getActiveFill(columnId);
  }
}
