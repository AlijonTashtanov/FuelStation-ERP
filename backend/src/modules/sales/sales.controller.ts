import { Body, Controller, Get, Param, Patch, Query, UseGuards } from '@nestjs/common';
import { JwtAuthGuard } from '../../common/guards/jwt-auth.guard';
import { PermissionsGuard } from '../../common/guards/permissions.guard';
import { RequirePermissions } from '../../common/decorators/permissions.decorator';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { SalesService } from './sales.service';
import { PaymentMethod, PaymentLine } from './sale.entity';

type ActingUser = {
  id: string;
  roleName?: string | null;
  isSuperAdmin?: boolean;
  salesScopeShift?: boolean | null;
};

/** Shift-scoped roles see ONLY their own sales in the current open shift —
 *  never other shifts/operators; everyone else sees everything. The scope is
 *  the role's `salesScopeShift` flag (editable in the role editor); NULL means
 *  the legacy default — scoped only when the role is named 'Operator' — so
 *  tenants that predate the flag keep their behaviour untouched.
 *  Returns the user's own id to force-scope the query, or undefined. */
function operatorScope(me: ActingUser): string | undefined {
  if (me?.isSuperAdmin) return undefined;
  const scoped = me?.salesScopeShift ?? me?.roleName === 'Operator';
  return scoped ? me.id : undefined;
}

@Controller('sales')
@UseGuards(JwtAuthGuard, PermissionsGuard)
export class SalesController {
  constructor(private readonly svc: SalesService) {}

  @Get()
  @RequirePermissions('sales.read')
  list(
    @CurrentUser() me: ActingUser,
    @Query('from') from?: string,
    @Query('to') to?: string,
    @Query('shiftId') shiftId?: string,
    @Query('columnId') columnId?: string,
    @Query('operatorId') operatorId?: string,
    @Query('clientId') clientId?: string,
    @Query('paymentMethod') paymentMethod?: any,
    @Query('page') page = '1',
    @Query('limit') limit = '50',
  ) {
    return this.svc.list({
      from: from ? new Date(from) : undefined,
      to: to ? new Date(to) : undefined,
      shiftId, columnId, operatorId, clientId, paymentMethod,
      page: Number(page),
      limit: Number(limit),
      forOperatorId: operatorScope(me),
    });
  }

  /** Correct a sale's payment — a single method OR a split breakdown — only
   *  allowed while the sale is still in the current open shift (enforced in the
   *  service). Body: `{ paymentMethod }` or `{ payments: [{method, amount}] }`. */
  @Patch(':id/payment-method')
  @RequirePermissions('sales.write')
  updatePayment(
    @Param('id') id: string,
    @Body('paymentMethod') paymentMethod?: PaymentMethod,
    @Body('payments') payments?: PaymentLine[] | null,
  ) {
    return this.svc.updatePayment(id, { paymentMethod, payments });
  }

  /** Correct a sale's ATTRIBUTION — client and/or vehicle plate — within the same
   *  open-shift window as the payment correction. The corporate ledger (refuel row
   *  + the client's charge) is moved with it in the service. Body:
   *  `{ clientId?, vehiclePlate? }` — an OMITTED key keeps the current value,
   *  `null` clears it. Same `sales.write` grant the payment edit uses — Admin and
   *  Operator both have it out of the box, no new permission code. */
  @Patch(':id/client')
  @RequirePermissions('sales.write')
  updateClient(
    @Param('id') id: string,
    @Body('clientId') clientId?: string | null,
    @Body('vehiclePlate') vehiclePlate?: string | null,
  ) {
    return this.svc.updateClient(id, { clientId, vehiclePlate });
  }

  /** Combined correction used by the Sales row-edit modal — attribution AND
   *  payment in ONE request, applied in the order the service decides (attaching
   *  a client before a 'debt' tender, changing the tender before detaching one).
   *  Body: any of `{ clientId?, vehiclePlate?, paymentMethod?, payments? }`; an
   *  OMITTED key keeps the current value, `null` clears it — so a field the
   *  operator never touched is not rewritten. Same `sales.write` grant as the
   *  two granular routes above, which stay available. */
  @Patch(':id')
  @RequirePermissions('sales.write')
  update(
    @Param('id') id: string,
    @Body('clientId') clientId?: string | null,
    @Body('vehiclePlate') vehiclePlate?: string | null,
    @Body('paymentMethod') paymentMethod?: PaymentMethod,
    @Body('payments') payments?: PaymentLine[] | null,
  ) {
    return this.svc.updateSale(id, { clientId, vehiclePlate, paymentMethod, payments });
  }

  /** Total 'lost' (offline/pult-recovered) litres for a shift — shown in the
   *  shift-close & handover UI. */
  @Get('lost')
  @RequirePermissions('sales.read')
  async lost(@Query('shiftId') shiftId?: string) {
    return { lostLiters: await this.svc.lostLitersForShift(shiftId ?? null) };
  }

  /** Per-tender breakdown feeding the Sales page tender chips. Same filters as
   *  /totals but NEVER filtered by paymentMethod — the chips show every
   *  tender's slice even while one tender is the active table filter. */
  @Get('totals/by-method')
  @RequirePermissions('sales.read')
  totalsByMethod(
    @CurrentUser() me: ActingUser,
    @Query('from') from?: string,
    @Query('to') to?: string,
    @Query('shiftId') shiftId?: string,
    @Query('columnId') columnId?: string,
    @Query('operatorId') operatorId?: string,
    @Query('clientId') clientId?: string,
  ) {
    return this.svc.totalsByMethod({
      from: from ? new Date(from) : undefined,
      to: to ? new Date(to) : undefined,
      shiftId, columnId, operatorId, clientId,
      forOperatorId: operatorScope(me),
    });
  }

  @Get('totals')
  @RequirePermissions('sales.read')
  totals(
    @CurrentUser() me: ActingUser,
    @Query('from') from?: string,
    @Query('to') to?: string,
    @Query('shiftId') shiftId?: string,
    @Query('columnId') columnId?: string,
    @Query('operatorId') operatorId?: string,
    @Query('clientId') clientId?: string,
    @Query('paymentMethod') paymentMethod?: any,
  ) {
    return this.svc.totals({
      from: from ? new Date(from) : undefined,
      to: to ? new Date(to) : undefined,
      shiftId, columnId, operatorId, clientId, paymentMethod,
      forOperatorId: operatorScope(me),
    });
  }
}
