import {
  Body,
  Controller,
  Delete,
  Get,
  Param,
  Patch,
  Post,
  UseGuards,
} from '@nestjs/common';
import { JwtAuthGuard } from '../../common/guards/jwt-auth.guard';
import { PermissionsGuard } from '../../common/guards/permissions.guard';
import { RequirePermissions } from '../../common/decorators/permissions.decorator';
import { RolesService } from './roles.service';
import { CreateRoleDto, UpdateRoleDto } from './dto/role.dto';

@Controller('roles')
@UseGuards(JwtAuthGuard, PermissionsGuard)
export class RolesController {
  constructor(private readonly svc: RolesService) {}

  @Get()
  @RequirePermissions('roles.read')
  list() {
    return this.svc.list();
  }

  @Post()
  @RequirePermissions('roles.write')
  create(@Body() dto: CreateRoleDto) {
    return this.svc.create(dto);
  }

  @Patch(':id')
  @RequirePermissions('roles.write')
  update(@Param('id') id: string, @Body() dto: UpdateRoleDto) {
    return this.svc.update(id, dto);
  }

  @Delete(':id')
  @RequirePermissions('roles.delete')
  remove(@Param('id') id: string) {
    return this.svc.remove(id);
  }
}
