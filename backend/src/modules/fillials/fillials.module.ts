import { Module } from '@nestjs/common';
import { FillialsService } from './fillials.service';
import { FillialsController } from './fillials.controller';
import { UsersModule } from '../users/users.module';

@Module({
  // UsersModule: a new fillial auto-creates its own super-admin on create().
  imports: [UsersModule],
  providers: [FillialsService],
  controllers: [FillialsController],
  exports: [FillialsService],
})
export class FillialsModule {}
