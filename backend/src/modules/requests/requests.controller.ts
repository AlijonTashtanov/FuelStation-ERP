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
import {
  ArrayMinSize,
  IsArray,
  IsIn,
  IsNumber,
  IsOptional,
  IsString,
  Length,
  Min,
  ValidateNested,
} from 'class-validator';
import { Type } from 'class-transformer';
import { JwtAuthGuard } from '../../common/guards/jwt-auth.guard';
import { PermissionsGuard } from '../../common/guards/permissions.guard';
import { RequirePermissions } from '../../common/decorators/permissions.decorator';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { RequestsService } from './requests.service';

class ItemDto {
  @IsString() @Length(1, 128) name: string;
  @IsNumber() @Min(0.001) qty: number;
  @IsNumber() @Min(0) unitPrice: number;
  @IsOptional() @IsString() @Length(0, 128) source?: string;
}

class CreateRequestDto {
  @IsIn(['gas', 'stationery', 'spare_parts', 'other']) type: 'gas' | 'stationery' | 'spare_parts' | 'other';
  // Optional for a gas request (the service insists on it for every other kind).
  @IsOptional() @IsString() @Length(0, 255) title?: string;
  @IsOptional() @IsIn(['normal', 'urgent']) priority?: 'normal' | 'urgent';
  @IsOptional() @IsNumber() @Min(0.001) quantityValue?: number;
  @IsOptional() @IsIn(['liter', 'tonne', 'kg', 'dona', 'komplekt', 'quti', 'metr']) quantityUnit?: 'liter' | 'tonne' | 'kg' | 'dona' | 'komplekt' | 'quti' | 'metr';
  @IsOptional() @IsArray() @ValidateNested({ each: true }) @Type(() => ItemDto) items?: ItemDto[];
  @IsOptional() @IsString() @Length(0, 2000) note?: string;
}

class UpdateRequestDto {
  @IsOptional() @IsString() @Length(0, 255) title?: string;
  @IsOptional() @IsIn(['normal', 'urgent']) priority?: 'normal' | 'urgent';
  // null clears the (optional) amount of a gas request.
  @IsOptional() @IsNumber() @Min(0.001) quantityValue?: number | null;
  @IsOptional() @IsIn(['liter', 'tonne', 'kg', 'dona', 'komplekt', 'quti', 'metr']) quantityUnit?: 'liter' | 'tonne' | 'kg' | 'dona' | 'komplekt' | 'quti' | 'metr';
  @IsOptional() @IsArray() @ValidateNested({ each: true }) @Type(() => ItemDto) items?: ItemDto[];
  @IsOptional() @IsString() @Length(0, 2000) note?: string;
}

@Controller('requests')
@UseGuards(JwtAuthGuard, PermissionsGuard)
export class RequestsController {
  constructor(private readonly svc: RequestsService) {}

  @Get()
  @RequirePermissions('requests.read')
  list(
    @Query('from') from?: string,
    @Query('to') to?: string,
    @Query('type') type?: any,
    @Query('status') status?: any,
    @Query('page') page = '1',
    @Query('limit') limit = '50',
  ) {
    return this.svc.list({
      type,
      status,
      from: from ? new Date(from) : undefined,
      to: to ? new Date(to) : undefined,
      page: Number(page),
      limit: Number(limit),
    });
  }

  @Get('pending-count')
  @RequirePermissions('requests.read')
  pending() {
    return this.svc.pendingCount().then((count) => ({ count }));
  }

  @Post()
  @RequirePermissions('requests.write')
  create(@Body() dto: CreateRequestDto, @CurrentUser('id') me: string) {
    return this.svc.create({ ...dto, authorId: me });
  }

  @Patch(':id')
  @RequirePermissions('requests.write')
  update(@Param('id') id: string, @Body() dto: UpdateRequestDto) {
    return this.svc.update(id, dto);
  }

  @Delete(':id')
  @RequirePermissions('requests.delete')
  remove(@Param('id') id: string) {
    return this.svc.remove(id);
  }
}
