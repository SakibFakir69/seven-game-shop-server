import {
  Body,
  Controller,
  Get,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Put,
  Query,
  Req,
  UseGuards,
} from '@nestjs/common';
import { AuthGuard } from '@nestjs/passport';

import { RolesGuard } from '../auth/roles.guard.js';
import { Roles } from '../auth/roles.decorator.js';
import {
  ImportSupplierGameDto,
  LinkSupplierGameDto,
  PricingHistoryQueryDto,
  SetRegionDto,
  SyncSupplierDto,
  UpdatePackagePricingDto,
  UpdatePricingSettingsDto,
  UpdateUsdtRateDto,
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

  /** The supplier's games, for linking a shop game to one. */
  @Get('supplier-games')
  supplierGames() {
    return this.pricing.supplierGames();
  }

  /** Add a new game from a RechargeGames game, switched off, and import its packages. */
  @Post('supplier-games/import')
  importSupplierGame(@Body() dto: ImportSupplierGameDto, @Req() req: any) {
    return this.pricing.importSupplierGame(dto.slug, actorFrom(req));
  }

  /** Link this game to a supplier game (null unlinks), then sync it. */
  @Put('games/:gameId/supplier-game')
  linkSupplierGame(
    @Param('gameId', new ParseUUIDPipe()) gameId: string,
    @Body() dto: LinkSupplierGameDto,
    @Req() req: any,
  ) {
    return this.pricing.linkSupplierGame(gameId, dto.slug ?? null, actorFrom(req));
  }

  /** One game's pricing settings, packages and preview values. */
  @Get('games/:gameId')
  getGame(@Param('gameId', new ParseUUIDPipe()) gameId: string) {
    return this.pricing.getGamePricing(gameId);
  }

  /** Update the game's profit margin, default mode and visibility. */
  @Patch('games/:gameId/settings')
  updateSettings(
    @Param('gameId', new ParseUUIDPipe()) gameId: string,
    @Body() dto: UpdatePricingSettingsDto,
    @Req() req: any,
  ) {
    return this.pricing.updateGameSettings(gameId, dto, actorFrom(req));
  }

  /** The supplier's regions for this game and which ones the shop sells. */
  @Get('games/:gameId/regions')
  getRegions(@Param('gameId', new ParseUUIDPipe()) gameId: string) {
    return this.pricing.supplierRegions(gameId);
  }

  /** Switch one region of this game on or off. */
  @Put('games/:gameId/regions')
  setRegion(
    @Param('gameId', new ParseUUIDPipe()) gameId: string,
    @Body() dto: SetRegionDto,
    @Req() req: any,
  ) {
    return this.pricing.setRegionEnabled(gameId, dto.region, dto.enabled, actorFrom(req));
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

  /** Connection status / API key + webhook secret presence (never values). */
  @Get('supplier/health')
  supplierHealth() {
    return this.pricing.checkSupplierHealth();
  }

  /** The one USDT -> BDT rate used for every RechargeGames price. */
  @Get('rate')
  rate() {
    return this.pricing.getRate();
  }

  @Patch('rate')
  setRate(@Body() dto: UpdateUsdtRateDto, @Req() req: any) {
    return this.pricing.setRate(dto.usdtRate, actorFrom(req));
  }

  /** Pricing audit trail with game/package joins. */
  @Get('history')
  history(@Query() query: PricingHistoryQueryDto) {
    return this.pricing.listHistory(query);
  }
}
