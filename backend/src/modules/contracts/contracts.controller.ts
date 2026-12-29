import {
  Body,
  Controller,
  Delete,
  Get,
  Param,
  Patch,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import { JwtAuthGuard } from '../../common/guards/jwt-auth.guard';
import { PermissionsGuard } from '../../common/guards/permissions.guard';
import { RequirePermissions } from '../../common/decorators/permissions.decorator';
import { ContractsService } from './contracts.service';
import {
  IsDateString,
  IsIn,
  IsNumber,
  IsOptional,
  IsString,
  Length,
  Min,
} from 'class-validator';

class CreateContractDto {
  @IsString() @Length(1, 64) number: string;
  @IsString() clientId: string;
  @IsDateString() validFrom: string;
  @IsDateString() validTo: string;
  @IsOptional() @IsIn(['draft', 'active', 'expired', 'terminated']) status?: any;
  @IsOptional() @IsNumber() @Min(0) agreedPricePerLiter?: number;
  @IsOptional() @IsNumber() @Min(0) creditLimit?: number;
  @IsOptional() @IsString() terms?: string;
}
class UpdateContractDto {
  @IsOptional() @IsString() number?: string;
  @IsOptional() @IsDateString() validFrom?: string;
  @IsOptional() @IsDateString() validTo?: string;
  @IsOptional() @IsIn(['draft', 'active', 'expired', 'terminated']) status?: any;
  @IsOptional() @IsNumber() @Min(0) agreedPricePerLiter?: number;
  @IsOptional() @IsNumber() @Min(0) creditLimit?: number;
  @IsOptional() @IsString() terms?: string;
}

@Controller('contracts')
@UseGuards(JwtAuthGuard, PermissionsGuard)
export class ContractsController {
  constructor(private readonly svc: ContractsService) {}

  @Get()
  @RequirePermissions('contracts.read')
  list(
    @Query('clientId') clientId?: string,
    @Query('status') status?: string,
    @Query('page') page = '1',
    @Query('limit') limit = '50',
  ) {
    return this.svc.list({
      clientId,
      status,
      page: Number(page),
      limit: Number(limit),
    });
  }

  @Get('upcoming')
  @RequirePermissions('contracts.read')
  upcoming(@Query('days') days = '30') {
    return this.svc.upcomingExpirations(Number(days));
  }

  @Get(':id')
  @RequirePermissions('contracts.read')
  get(@Param('id') id: string) {
    return this.svc.get(id);
  }

  @Post()
  @RequirePermissions('contracts.write')
  create(@Body() dto: CreateContractDto) {
    return this.svc.create(dto as any);
  }

  @Patch(':id')
  @RequirePermissions('contracts.write')
  update(@Param('id') id: string, @Body() dto: UpdateContractDto) {
    return this.svc.update(id, dto as any);
  }

  @Delete(':id')
  @RequirePermissions('contracts.delete')
  remove(@Param('id') id: string) {
    return this.svc.remove(id);
  }
}
