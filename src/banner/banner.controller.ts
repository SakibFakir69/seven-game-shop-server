import {
  Body,
  Controller,
  Delete,
  Get,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  UseGuards,
  UseInterceptors,
  UploadedFile,
  BadRequestException,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { memoryStorage } from 'multer';
import { AuthGuard } from '@nestjs/passport';
import { Transform } from 'class-transformer';
import {
  IsBoolean,
  IsInt,
  IsOptional,
  IsString,
  Max,
  Matches,
  MaxLength,
  Min,
} from 'class-validator';

import { RolesGuard } from '../auth/roles.guard.js';
import { Roles } from '../auth/roles.decorator.js';

import { BannersService } from './banner.service.js';
import { PublicCache } from '../common/public-cache.js';

const imageUploadOptions = {
  storage: memoryStorage(),
  limits: { fileSize: 5 * 1024 * 1024 },
  fileFilter: (_req: any, file: Express.Multer.File, cb: any) => {
    if (!/^image\/(jpeg|png|webp|gif)$/.test(file.mimetype)) {
      return cb(new BadRequestException('Only jpeg, png, webp or gif allowed'), false);
    }
    cb(null, true);
  },
};

const trim = ({ value }: { value: unknown }) =>
  typeof value === 'string' ? value.trim() : value;

export class CreateBannerDto {
  @IsOptional()
  @Transform(trim)
  @IsString()
  @MaxLength(150)
  title?: string;

  @IsOptional()
  @Transform(trim)
  @IsString()
  @MaxLength(300)
  subtitle?: string;

  @IsOptional()
  @Transform(trim)
  @IsString()
  @MaxLength(2048)
  // A path on this site or an http(s) link; never javascript: or //host.
  @Matches(/^(|\/(?![/\\])[^\s\\]*|https?:\/\/[^\s\\]+)$/i, {
    message: 'linkUrl must be a path starting with / or an http(s) link',
  })
  linkUrl?: string;
}

export class UpdateBannerDto {
  @IsOptional()
  @Transform(trim)
  @IsString()
  @MaxLength(150)
  title?: string;

  @IsOptional()
  @Transform(trim)
  @IsString()
  @MaxLength(300)
  subtitle?: string;

  @IsOptional()
  @Transform(trim)
  @IsString()
  @MaxLength(2048)
  // A path on this site or an http(s) link; never javascript: or //host.
  @Matches(/^(|\/(?![/\\])[^\s\\]*|https?:\/\/[^\s\\]+)$/i, {
    message: 'linkUrl must be a path starting with / or an http(s) link',
  })
  linkUrl?: string;

  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(100000)
  displayOrder?: number;

  @IsOptional()
  @IsBoolean()
  isActive?: boolean;
}

@Controller('banners')
export class BannersController {
  constructor(private readonly bannersService: BannersService) {}

  // Public — homepage storefront
  @Get('active')
  @PublicCache(60)
  getActive() {
    return this.bannersService.getActiveBanners();
  }

  // Admin only
  @UseGuards(AuthGuard('supabase'), RolesGuard)
  @Roles('admin', 'super_admin')
  @Get()
  listAll() {
    return this.bannersService.listAll();
  }

  @UseGuards(AuthGuard('supabase'), RolesGuard)
  @Roles('admin', 'super_admin')
  @Post()
  @UseInterceptors(FileInterceptor('image', imageUploadOptions))
  create(
    @UploadedFile() file: Express.Multer.File,
    @Body() body: CreateBannerDto,
  ) {
    return this.bannersService.create(file, body);
  }

  @UseGuards(AuthGuard('supabase'), RolesGuard)
  @Roles('admin', 'super_admin')
  @Patch(':id')
  update(
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body() body: UpdateBannerDto,
  ) {
    return this.bannersService.update(id, body);
  }

  @UseGuards(AuthGuard('supabase'), RolesGuard)
  @Roles('admin', 'super_admin')
  @Post(':id/activate')
  activate(@Param('id', new ParseUUIDPipe()) id: string) {
    return this.bannersService.activate(id);
  }

  @UseGuards(AuthGuard('supabase'), RolesGuard)
  @Roles('admin', 'super_admin')
  @Post(':id/deactivate')
  deactivate(@Param('id', new ParseUUIDPipe()) id: string) {
    return this.bannersService.deactivate(id);
  }

  @UseGuards(AuthGuard('supabase'), RolesGuard)
  @Roles('admin', 'super_admin')
  @Delete(':id')
  delete(@Param('id', new ParseUUIDPipe()) id: string) {
    return this.bannersService.delete(id);
  }
}
