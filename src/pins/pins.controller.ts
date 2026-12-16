import {
  Body,
  Controller,
  Delete,
  Get,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
  Req,
  UseGuards,
} from '@nestjs/common';
import { AuthGuard } from '@nestjs/passport';

import { RolesGuard } from '../auth/roles.guard.js';
import { Roles } from '../auth/roles.decorator.js';
import { PinsService } from './pins.service.js';
import { CreatePinDto } from './dto/create-pin.dto.js';
import { PinBatchQueryDto, PinQueryDto } from './dto/pin-query.dto.js';

@Controller('admin/pins')
@UseGuards(AuthGuard('supabase'), RolesGuard)
@Roles('admin')
export class PinsController {
  constructor(private readonly pins: PinsService) {}

  /**
   * Add PIN stock. Only amount + buy price are needed:
   *   { "amount": 400, "buyPrice": 780 }
   * Optional `quantity` buys several identical PINs at once.
   */
  @Post()
  add(@Req() req: any, @Body() dto: CreatePinDto) {
    return this.pins.createBatch(dto, req.user.id);
  }

  /** Same as POST /admin/pins; kept for existing integrations. */
  @Post('batches')
  createBatch(@Req() req: any, @Body() dto: CreatePinDto) {
    return this.pins.createBatch(dto, req.user.id);
  }

  @Get('batches')
  listBatches(@Query() query: PinBatchQueryDto) {
    return this.pins.listBatches({
      page: query.page === undefined ? undefined : Number(query.page),
      limit: query.limit === undefined ? undefined : Number(query.limit),
    });
  }

  @Get('batches/:id')
  getBatch(@Param('id', new ParseUUIDPipe()) id: string) {
    return this.pins.getBatch(id);
  }

  @Delete('batches/:id')
  removeBatch(@Param('id', new ParseUUIDPipe()) id: string) {
    return this.pins.removeBatch(id);
  }

  /** Stock value + available PINs per amount. */
  @Get('summary')
  summary() {
    return this.pins.summary();
  }

  /** PIN stock list. ?status=available|sold|void&amount=400&search= */
  @Get()
  list(@Query() query: PinQueryDto) {
    return this.pins.listPins({
      status: query.status,
      amount: query.amount === undefined ? undefined : Number(query.amount),
      search: query.search,
      page: query.page === undefined ? undefined : Number(query.page),
      limit: query.limit === undefined ? undefined : Number(query.limit),
    });
  }

  @Get(':id')
  getOne(@Param('id', new ParseUUIDPipe()) id: string) {
    return this.pins.getPin(id);
  }

  /** Void an unused PIN (wrong amount, damaged stock, etc.). */
  @Post(':id/void')
  voidPin(@Param('id', new ParseUUIDPipe()) id: string) {
    return this.pins.voidPin(id);
  }
}
