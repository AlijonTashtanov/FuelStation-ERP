import { Body, Controller, Get, Param, Patch, Post, UseGuards } from '@nestjs/common';
import { JwtAuthGuard } from '../../common/guards/jwt-auth.guard';
import { PermissionsGuard } from '../../common/guards/permissions.guard';
import { SuperAdminGuard } from '../../common/guards/super-admin.guard';
import { RequirePermissions } from '../../common/decorators/permissions.decorator';
import { FillialsService } from './fillials.service';
import { CreateFillialDto, UpdateFillialDto } from './dto/fillial.dto';

@Controller('fillials')
@UseGuards(JwtAuthGuard, PermissionsGuard)
export class FillialsController {
  constructor(private readonly svc: FillialsService) {}

  @Get()
  @RequirePermissions('settings.read')
  list() {
    return this.svc.list();
  }

  // Branch topology = super-admin only. With merely `settings.write` an Admin
  // could otherwise create a branch and, with it, a known-password super-admin.
  @Post()
  @UseGuards(SuperAdminGuard)
  create(@Body() dto: CreateFillialDto) {
    return this.svc.create(dto);
  }

  @Patch(':id')
  @UseGuards(SuperAdminGuard)
  update(@Param('id') id: string, @Body() dto: UpdateFillialDto) {
    return this.svc.update(id, dto);
  }

  @Post(':id/set-current')
  @UseGuards(SuperAdminGuard)
  setCurrent(@Param('id') id: string) {
    return this.svc.setCurrent(id);
  }
}
