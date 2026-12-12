import {
  Controller,
  Get,
  Post,
  Delete,
  Param,
  UseGuards,
  UseInterceptors,
  UploadedFile,
  BadRequestException,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { memoryStorage } from 'multer';
import { AuthGuard } from '@nestjs/passport';

import { RolesGuard } from '../auth/roles.guard.js';
import { Roles } from '../auth/roles.decorator.js';

import { BannersService } from './banner.service.js';

const imageUploadOptions = {
  storage: memoryStorage(),
  limits: { fileSize: 5 * 1024 * 1024 }, // 5MB
  fileFilter: (_req: any, file: Express.Multer.File, cb: any) => {
    if (!/^image\/(jpeg|png|webp|gif)$/.test(file.mimetype)) {
      return cb(new BadRequestException('Only jpeg, png, webp or gif allowed'), false);
    }
    cb(null, true);
  },
};

@Controller('banners')
export class BannersController {
  constructor(private readonly bannersService: BannersService) {}

  // Public — homepage top-e dekhabe
  @Get('active')
  getActive() {
    return this.bannersService.getActiveBanners();
  }

  // Admin only
  @UseGuards(AuthGuard('supabase'), RolesGuard)
  @Roles('admin')
  @Get()
  listAll() {
    return this.bannersService.listAll();
  }

  @UseGuards(AuthGuard('supabase'), RolesGuard)
  @Roles('admin')
  @Post()
  @UseInterceptors(FileInterceptor('image', imageUploadOptions))
  create(@UploadedFile() file: Express.Multer.File) {
    return this.bannersService.create(file);
  }

  @UseGuards(AuthGuard('supabase'), RolesGuard)
  @Roles('admin')
  @Post(':id/deactivate')
  deactivate(@Param('id') id: string) {
    return this.bannersService.deactivate(id);
  }

  @UseGuards(AuthGuard('supabase'), RolesGuard)
  @Roles('admin')
  @Delete(':id')
  delete(@Param('id') id: string) {
    return this.bannersService.delete(id);
  }
}