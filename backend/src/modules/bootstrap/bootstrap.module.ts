import { Module } from '@nestjs/common';
import { BootstrapService } from './bootstrap.service';
import { PermissionsModule } from '../permissions/permissions.module';
import { RolesModule } from '../roles/roles.module';
import { UsersModule } from '../users/users.module';
import { FillialsModule } from '../fillials/fillials.module';

@Module({
  imports: [PermissionsModule, RolesModule, UsersModule, FillialsModule],
  providers: [BootstrapService],
})
export class BootstrapModule {}
