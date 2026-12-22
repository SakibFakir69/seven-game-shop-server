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
  UseGuards,
} from '@nestjs/common';

import { AuthGuard } from '@nestjs/passport';
import { RolesGuard } from '../auth/roles.guard.js';
import { Roles } from '../auth/roles.decorator.js';
import { PackagesService } from './packages.service.js';
import { CreatePackageDto } from './dto/create-package.dto.js';
import { UpdatePackageDto } from './dto/update-package.dto.js';
import { ReorderPackagesDto } from './dto/reorder-packages.dto.js';

@Controller('admin/packages')
@UseGuards(AuthGuard('supabase'), RolesGuard)
@Roles('admin', 'super_admin')
export class PackagesController {
  constructor(private readonly packagesService: PackagesService) {}

  @Post()
  create(@Body() dto: CreatePackageDto) {
    return this.packagesService.create(dto);
  }

  @Get()
  findAll(
    @Query('gameId') gameId?: string,
    @Query('isActive') isActive?: string,
    @Query('search') search?: string,
    @Query('page') page = '1',
    @Query('limit') limit = '20',
  ) {
    return this.packagesService.findAll({
      gameId: gameId || undefined,
      isActive:
        isActive === undefined || isActive === ''
          ? undefined
          : isActive === 'true',
      search: search || undefined,
      page: Number(page),
      limit: Number(limit),
    });
  }

  /** Games with their Bangladesh and global packages, active only by default. */
  @Get('by-game')
  listByGame(
    @Query('includeInactive') includeInactive?: string,
    @Query('search') search?: string,
  ) {
    return this.packagesService.listByGame({
      includeInactive: includeInactive === 'true',
      search: search?.slice(0, 100) || undefined,
    });
  }

  @Post('reorder')
  reorder(@Body() dto: ReorderPackagesDto) {
    return this.packagesService.reorder(dto.items);
  }

  @Get(':id')
  findOne(@Param('id', new ParseUUIDPipe()) id: string) {
    return this.packagesService.findOne(id);
  }

  @Patch(':id')
  update(
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body() dto: UpdatePackageDto,
  ) {
    return this.packagesService.update(id, dto);
  }

  @Post(':id/activate')
  activate(@Param('id', new ParseUUIDPipe()) id: string) {
    return this.packagesService.setActive(id, true);
  }

  @Post(':id/deactivate')
  deactivate(@Param('id', new ParseUUIDPipe()) id: string) {
    return this.packagesService.setActive(id, false);
  }

  @Delete(':id')
  remove(@Param('id', new ParseUUIDPipe()) id: string) {
    return this.packagesService.remove(id);
  }
}
