import {
  Body,
  Controller,
  Delete,
  Get,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Query,
  Req,
  UseGuards,
} from '@nestjs/common';
import { AuthGuard } from '@nestjs/passport';
import { Transform } from 'class-transformer';
import {
  IsIn,
  IsInt,
  IsNumber,
  IsOptional,
  IsString,
  IsUUID,
  Matches,
  Max,
  MaxLength,
  Min,
  MinLength,
} from 'class-validator';

import { RolesGuard } from '../auth/roles.guard.js';
import { Roles } from '../auth/roles.decorator.js';
import { FinanceService } from './finance.service.js';

const trim = ({ value }: { value: unknown }) =>
  typeof value === 'string' ? value.trim() : value;
const emptyToNull = ({ value }: { value: unknown }) =>
  value === '' || value === undefined ? null : value;

const EXPENSE_CATEGORIES = [
  'Ads',
  'Hosting',
  'Staff',
  'Software',
  'Logistics',
  'Utilities',
  'Rent',
  'Marketing',
  'Equipment',
  'Other',
] as const;
const INVESTMENT_TYPES = ['capital', 'equity', 'loan', 'other'] as const;
const INVESTMENT_STATUSES = ['active', 'returned', 'withdrawn'] as const;

class PageQueryDto {
  @IsOptional()
  @IsString()
  @MaxLength(100)
  search?: string;

  @IsOptional()
  @IsString()
  @Matches(/^\d{1,4}$/)
  page?: string;

  @IsOptional()
  @IsString()
  @Matches(/^\d{1,4}$/)
  limit?: string;
}

class PurchaseQueryDto extends PageQueryDto {
  @IsOptional()
  @IsString()
  @MaxLength(120)
  supplier?: string;

  @IsOptional()
  @IsString()
  @MaxLength(64)
  packageId?: string;

  @IsOptional()
  @IsIn(['all', 'unpaid', 'partial', 'paid'])
  status?: string;

  @IsOptional()
  @IsString()
  from?: string;

  @IsOptional()
  @IsString()
  to?: string;
}

class CreatePurchaseDto {
  @IsOptional()
  @IsUUID()
  packageId?: string;

  @IsOptional()
  @Transform(trim)
  @IsString()
  @MaxLength(120)
  supplier?: string;

  @IsOptional()
  @Transform(trim)
  @IsString()
  @MaxLength(100)
  reference?: string;

  @IsOptional()
  @Transform(trim)
  @IsString()
  @MaxLength(1000)
  note?: string;

  @IsInt()
  @Min(1)
  @Max(500)
  quantity!: number;

  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  @Max(100000000)
  unitCost!: number;

  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  @Max(1000000000)
  amountPaid?: number;

  @IsOptional()
  @IsString()
  purchasedAt?: string;
}

class PurchasePaymentDto {
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0.01)
  @Max(100000000)
  amount!: number;

  @IsOptional()
  @Transform(trim)
  @IsString()
  @MaxLength(500)
  note?: string;

  @IsOptional()
  @Transform(trim)
  @IsString()
  @MaxLength(60)
  paymentMethod?: string;
}

class ExpenseQueryDto extends PageQueryDto {
  @IsOptional()
  @IsIn(['all', ...EXPENSE_CATEGORIES])
  category?: string;

  @IsOptional()
  @IsString()
  from?: string;

  @IsOptional()
  @IsString()
  to?: string;
}

class CreateExpenseDto {
  @Transform(trim)
  @IsString()
  @MinLength(2)
  @MaxLength(150)
  title!: string;

  @IsIn(EXPENSE_CATEGORIES)
  category!: string;

  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0.01)
  @Max(100000000)
  amount!: number;

  @IsOptional()
  @Transform(emptyToNull)
  @IsString()
  @MaxLength(60)
  paymentMethod?: string | null;

  @IsOptional()
  @Transform(emptyToNull)
  @IsString()
  @MaxLength(120)
  vendor?: string | null;

  @IsOptional()
  @Transform(emptyToNull)
  @IsString()
  @MaxLength(100)
  reference?: string | null;

  @IsOptional()
  @IsString()
  @Matches(/^\d{4}-\d{2}-\d{2}$/)
  expenseDate?: string;

  @IsOptional()
  @Transform(emptyToNull)
  @IsString()
  @MaxLength(1000)
  notes?: string | null;
}

class UpdateExpenseDto {
  @IsOptional()
  @Transform(trim)
  @IsString()
  @MinLength(2)
  @MaxLength(150)
  title?: string;

  @IsOptional()
  @IsIn(EXPENSE_CATEGORIES)
  category?: string;

  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0.01)
  @Max(100000000)
  amount?: number;

  @IsOptional()
  @Transform(emptyToNull)
  @IsString()
  @MaxLength(60)
  paymentMethod?: string | null;

  @IsOptional()
  @Transform(emptyToNull)
  @IsString()
  @MaxLength(120)
  vendor?: string | null;

  @IsOptional()
  @Transform(emptyToNull)
  @IsString()
  @MaxLength(100)
  reference?: string | null;

  @IsOptional()
  @IsString()
  @Matches(/^\d{4}-\d{2}-\d{2}$/)
  expenseDate?: string;

  @IsOptional()
  @Transform(emptyToNull)
  @IsString()
  @MaxLength(1000)
  notes?: string | null;
}

class InvestmentQueryDto extends PageQueryDto {
  @IsOptional()
  @IsIn(['all', ...INVESTMENT_STATUSES])
  status?: string;

  @IsOptional()
  @IsIn(['all', ...INVESTMENT_TYPES])
  type?: string;
}

class CreateInvestmentDto {
  @Transform(trim)
  @IsString()
  @MinLength(2)
  @MaxLength(120)
  investorName!: string;

  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0.01)
  @Max(1000000000)
  amount!: number;

  @IsOptional()
  @IsIn(INVESTMENT_TYPES)
  investmentType?: (typeof INVESTMENT_TYPES)[number];

  @IsOptional()
  @IsIn(INVESTMENT_STATUSES)
  status?: (typeof INVESTMENT_STATUSES)[number];

  @IsOptional()
  @Transform(emptyToNull)
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  @Max(1000000000)
  expectedReturn?: number | null;

  @IsOptional()
  @IsString()
  @Matches(/^\d{4}-\d{2}-\d{2}$/)
  investedAt?: string;

  @IsOptional()
  @Transform(emptyToNull)
  @IsString()
  @MaxLength(1000)
  notes?: string | null;
}

class UpdateInvestmentDto {
  @IsOptional()
  @Transform(trim)
  @IsString()
  @MinLength(2)
  @MaxLength(120)
  investorName?: string;

  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0.01)
  @Max(1000000000)
  amount?: number;

  @IsOptional()
  @IsIn(INVESTMENT_TYPES)
  investmentType?: (typeof INVESTMENT_TYPES)[number];

  @IsOptional()
  @IsIn(INVESTMENT_STATUSES)
  status?: (typeof INVESTMENT_STATUSES)[number];

  @IsOptional()
  @Transform(emptyToNull)
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  @Max(1000000000)
  expectedReturn?: number | null;

  @IsOptional()
  @IsString()
  @Matches(/^\d{4}-\d{2}-\d{2}$/)
  investedAt?: string;

  @IsOptional()
  @Transform(emptyToNull)
  @IsString()
  @MaxLength(1000)
  notes?: string | null;
}

class ProfitLossQueryDto {
  @IsOptional()
  @IsString()
  from?: string;

  @IsOptional()
  @IsString()
  to?: string;
}

@Controller('admin/finance')
@UseGuards(AuthGuard('supabase'), RolesGuard)
@Roles('admin', 'super_admin')
export class FinanceController {
  constructor(private readonly finance: FinanceService) {}

  @Get('purchases')
  listPurchases(@Query() query: PurchaseQueryDto) {
    return this.finance.listPurchases({
      search: query.search,
      supplier: query.supplier,
      packageId: query.packageId,
      status: query.status === 'all' ? undefined : query.status,
      from: query.from,
      to: query.to,
      page: query.page === undefined ? undefined : Number(query.page),
      limit: query.limit === undefined ? undefined : Number(query.limit),
    });
  }

  @Post('purchases')
  createPurchase(@Req() req: any, @Body() dto: CreatePurchaseDto) {
    return this.finance.createPurchase(
      {
        packageId: dto.packageId,
        supplier: dto.supplier,
        reference: dto.reference,
        note: dto.note,
        quantity: dto.quantity,
        unitCost: dto.unitCost,
        amountPaid: dto.amountPaid,
        purchasedAt: dto.purchasedAt,
      },
      req.user.id,
    );
  }

  @Post('purchases/:id/payment')
  recordPayment(
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body() dto: PurchasePaymentDto,
  ) {
    return this.finance.recordPurchasePayment(id, dto);
  }

  @Get('supplier-balance')
  supplierBalance() {
    return this.finance.supplierBalance();
  }

  @Get('expenses')
  listExpenses(@Query() query: ExpenseQueryDto) {
    return this.finance.listExpenses({
      search: query.search,
      category: query.category === 'all' ? undefined : query.category,
      from: query.from,
      to: query.to,
      page: query.page === undefined ? undefined : Number(query.page),
      limit: query.limit === undefined ? undefined : Number(query.limit),
    });
  }

  @Post('expenses')
  createExpense(@Req() req: any, @Body() dto: CreateExpenseDto) {
    return this.finance.createExpense(dto, req.user.id);
  }

  @Patch('expenses/:id')
  updateExpense(@Param('id', new ParseUUIDPipe()) id: string, @Body() dto: UpdateExpenseDto) {
    return this.finance.updateExpense(id, dto);
  }

  @Delete('expenses/:id')
  removeExpense(@Param('id', new ParseUUIDPipe()) id: string) {
    return this.finance.removeExpense(id);
  }

  @Get('investments')
  listInvestments(@Query() query: InvestmentQueryDto) {
    return this.finance.listInvestments({
      search: query.search,
      status: query.status === 'all' ? undefined : query.status,
      type: query.type === 'all' ? undefined : query.type,
      page: query.page === undefined ? undefined : Number(query.page),
      limit: query.limit === undefined ? undefined : Number(query.limit),
    });
  }

  @Post('investments')
  createInvestment(@Req() req: any, @Body() dto: CreateInvestmentDto) {
    return this.finance.createInvestment(dto, req.user.id);
  }

  @Patch('investments/:id')
  updateInvestment(
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body() dto: UpdateInvestmentDto,
  ) {
    return this.finance.updateInvestment(id, dto);
  }

  @Delete('investments/:id')
  removeInvestment(@Param('id', new ParseUUIDPipe()) id: string) {
    return this.finance.removeInvestment(id);
  }

  @Get('profit-loss')
  profitLoss(@Query() query: ProfitLossQueryDto) {
    return this.finance.profitLoss(query.from, query.to);
  }
}
