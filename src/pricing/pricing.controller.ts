import {
  BadRequestException,
  Body,
  Controller,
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

import { RolesGuard } from '../auth/roles.guard.js';
import { Roles } from '../auth/roles.decorator.js';
import {
  PricingHistoryQueryDto,
  SyncSupplierDto,
  UpdatePackagePricingDto,
  UpdatePricingSettingsDto,
} from './dto/pricing.dto.js';
import { PricingService, type PricingActor } from './pricing.service.js';

function actorFrom(req: any): PricingActor {
  return {
    id: req?.user?.id ?? null,
    email: req?.user?.email ?? null,
    name: req?.user?.name ?? null,
    role: req?.user?.role ?? null,
  };
}

@Controller('admin/pricing')
@UseGuards(AuthGuard('supabase'), RolesGuard)
@Roles('admin', 'super_admin')
export class PricingController {
  constructor(private readonly pricing: PricingService) {}

  /** All games with pricing configuration + package counts. */
  @Get('games')
  listGames() {
    return this.pricing.listGames();
  }

  /** One game's pricing settings, packages and preview values. */
  @Get('games/:gameId')
  getGame(@Param('gameId', new ParseUUIDPipe()) gameId: string) {
    return this.pricing.getGamePricing(gameId);
  }

  /** Update per-game FX rate, margin, supplier, default mode, visibility. */
  @Patch('games/:gameId/settings')
  updateSettings(
    @Param('gameId', new ParseUUIDPipe()) gameId: string,
    @Body() dto: UpdatePricingSettingsDto,
    @Req() req: any,
  ) {
    return this.pricing.updateGameSettings(gameId, dto, actorFrom(req));
  }

  /** Sync one game from the supplier catalog. */
  @Post('games/:gameId/sync')
  syncGame(
    @Param('gameId', new ParseUUIDPipe()) gameId: string,
    @Req() req: any,
  ) {
    return this.pricing.syncSupplier({ gameId }, actorFrom(req));
  }

  /** Update a package's pricing mode, selling price and active status. */
  @Patch('packages/:packageId')
  updatePackage(
    @Param('packageId', new ParseUUIDPipe()) packageId: string,
    @Body() dto: UpdatePackagePricingDto,
    @Req() req: any,
  ) {
    return this.pricing.updatePackagePricing(packageId, dto, actorFrom(req));
  }

  /** Sync the whole RechargeGames catalog (imports new games unpublished). */
  @Post('sync')
  syncSupplier(@Body() dto: SyncSupplierDto, @Req() req: any) {
    return this.pricing.syncSupplier(dto, actorFrom(req));
  }

  /** Supplier connection status + linked game/package counts. */
  @Get('supplier/overview')
  supplierOverview() {
    return this.pricing.getSupplierOverview();
  }

  /** Connection status / API key + webhook secret presence (never values). */
  @Get('supplier/health')
  supplierHealth() {
    return this.pricing.checkSupplierHealth();
  }

  /** Safe server-side preview of the supplier catalog (no key exposed). */
  @Get('supplier/catalog')
  supplierCatalog(@Query('game') game?: string) {
    if (game !== undefined && game !== '') {
      if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(game)) {
        throw new BadRequestException('Invalid supplier game slug');
      }
    }
    return this.pricing.previewSupplierCatalog(game || undefined);
  }

  /** Pricing audit trail with game/package joins. */
  @Get('history')
  history(@Query() query: PricingHistoryQueryDto) {
    return this.pricing.listHistory(query);
  }
}
