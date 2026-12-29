import {
  Body,
  Controller,
  Delete,
  Get,
  Param,
  Post,
  Query,
  Res,
  UseGuards,
} from '@nestjs/common';
import { Response } from 'express';
import { JwtAuthGuard } from '../../common/guards/jwt-auth.guard';
import { PermissionsGuard } from '../../common/guards/permissions.guard';
import { RequirePermissions } from '../../common/decorators/permissions.decorator';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { ExpensesService } from './expenses.service';
import { ExportService } from '../statistics/export.service';
import { IsIn, IsNumber, IsOptional, IsString, Length, Min } from 'class-validator';

class CreateExpenseDto {
  @IsString() @Length(1, 255) title: string;
  @IsNumber() @Min(0.01) amount: number;
  @IsIn(['utility', 'salary', 'maintenance', 'supplies', 'tax', 'kamomat', 'oshiqcha', 'other'])
  category: 'utility' | 'salary' | 'maintenance' | 'supplies' | 'tax' | 'kamomat' | 'oshiqcha' | 'other';
  @IsOptional() @IsString() note?: string;
}

@Controller('expenses')
@UseGuards(JwtAuthGuard, PermissionsGuard)
export class ExpensesController {
  constructor(
    private readonly svc: ExpensesService,
    private readonly exp: ExportService,
  ) {}

  @Get()
  @RequirePermissions('expenses.read')
  list(
    @Query('from') from?: string,
    @Query('to') to?: string,
    @Query('shiftId') shiftId?: string,
    @Query('category') category?: any,
    @Query('page') page = '1',
    @Query('limit') limit = '50',
  ) {
    return this.svc.list({
      shiftId, category,
      from: from ? new Date(from) : undefined,
      to: to ? new Date(to) : undefined,
      page: Number(page),
      limit: Number(limit),
    });
  }

  /** Excel export of the expenses list. Accepts a `labels` object in the body
   *  so the workbook follows the caller's UI language; English defaults fill
   *  any missing field. POST (not GET+href) because labels can be ~hundreds of
   *  bytes and we want them on the request, not the URL. */
  @Post('export.xlsx')
  @RequirePermissions('expenses.read')
  async exportXlsx(
    @Body()
    body: {
      from?: string;
      to?: string;
      category?: string;
      shiftId?: string;
      labels?: {
        sheet?: string;
        date?: string;
        category?: string;
        title?: string;
        amount?: string;
        author?: string;
        note?: string;
      };
      /** Category enum → display name in the caller's UI language (e.g.
       *  `{ utility: 'Коммунальные', salary: 'Зарплата' }`). Falls back to the
       *  raw enum value if a key is missing. */
      categoryMap?: Record<string, string>;
    },
    @Res() res: Response,
  ) {
    const L = {
      sheet: body.labels?.sheet ?? 'Expenses',
      date: body.labels?.date ?? 'Date',
      category: body.labels?.category ?? 'Category',
      title: body.labels?.title ?? 'Title',
      amount: body.labels?.amount ?? 'Amount',
      author: body.labels?.author ?? 'Author',
      note: body.labels?.note ?? 'Note',
    };
    const catMap = body.categoryMap ?? {};
    const rows = await this.svc.listAll({
      // Category is validated by the service via the entity enum; the controller
      // just forwards what the page sent (same shape as the old GET endpoint).
      category: body.category as any,
      shiftId: body.shiftId,
      from: body.from ? new Date(body.from) : undefined,
      to: body.to ? new Date(body.to) : undefined,
    });
    const buf = await this.exp.toExcel(
      L.sheet,
      [
        { header: L.date, key: 'spentAt', width: 22 },
        { header: L.category, key: 'category', width: 18 },
        { header: L.title, key: 'title', width: 40 },
        { header: L.amount, key: 'amount', width: 16 },
        { header: L.author, key: 'authorName', width: 22 },
        { header: L.note, key: 'note', width: 30 },
      ],
      rows.map((r) => ({
        spentAt: new Date(r.spentAt).toLocaleString(),
        category: catMap[r.category] ?? r.category,
        title: r.title,
        amount: Number(r.amount),
        authorName: r.authorName,
        note: r.note ?? '',
      })),
    );
    res.setHeader(
      'Content-Type',
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    );
    const stamp = `${body.from ?? 'all'}_${body.to ?? 'all'}${body.category ? `_${body.category}` : ''}`;
    res.setHeader('Content-Disposition', `attachment; filename="expenses-${stamp}.xlsx"`);
    res.end(buf);
  }

  @Get('category-totals')
  @RequirePermissions('expenses.read')
  categoryTotals(
    @Query('from') from?: string,
    @Query('to') to?: string,
    @Query('shiftId') shiftId?: string,
  ) {
    return this.svc.categoryTotals({
      from: from ? new Date(from) : undefined,
      to: to ? new Date(to) : undefined,
      shiftId,
    });
  }

  @Post()
  @RequirePermissions('expenses.write')
  create(@Body() dto: CreateExpenseDto, @CurrentUser('id') me: string) {
    return this.svc.create({ ...dto, authorId: me });
  }

  @Delete(':id')
  @RequirePermissions('expenses.delete')
  remove(@Param('id') id: string) {
    return this.svc.remove(id);
  }
}
