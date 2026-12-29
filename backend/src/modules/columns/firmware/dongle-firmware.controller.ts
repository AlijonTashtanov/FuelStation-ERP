import { Controller, Get, Param, Post } from '@nestjs/common';
import { RequirePermissions } from '../../../common/decorators/permissions.decorator';
import { DongleFirmwareService } from './dongle-firmware.service';

/** v1.6 — the board firmware catalog and each column's update state (Settings → System card). */
@Controller('dongle-firmware')
export class DongleFirmwareController {
  constructor(private readonly firmware: DongleFirmwareService) {}

  @Get()
  @RequirePermissions('settings.read')
  snapshot() {
    return this.firmware.snapshot();
  }

  /** The manual "Yangilash": stage the catalog's image on this column's board now. */
  @Post(':id/update')
  @RequirePermissions('settings.write')
  update(@Param('id') id: string) {
    return this.firmware.update(id);
  }
}
