import {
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
import { Transform, Type } from 'class-transformer';
import {
  IsBoolean,
  IsIn,
  IsInt,
  IsOptional,
  IsString,
  IsUUID,
  Max,
  MaxLength,
  Min,
  MinLength,
} from 'class-validator';

import { Roles } from '../auth/roles.decorator.js';
import { RolesGuard } from '../auth/roles.guard.js';
import { PublicCache } from '../common/public-cache.js';
import {
  REVIEW_COMMENT_MAX,
  REVIEW_COMMENT_MIN,
  ReviewsService,
  type AdminReviewFilter,
} from './reviews.service.js';

export class CreateReviewDto {
  @IsUUID()
  orderId!: string;

  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(5)
  rating!: number;

  @Transform(({ value }) => (typeof value === 'string' ? value.trim() : value))
  @IsString()
  @MinLength(REVIEW_COMMENT_MIN)
  @MaxLength(REVIEW_COMMENT_MAX)
  comment!: string;
}

class AdminReviewQueryDto {
  @IsOptional()
  @IsIn(['all', 'landing', 'new', 'hidden'])
  filter?: AdminReviewFilter;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(10000)
  page?: number;
}

export class UpdateReviewDto {
  @IsOptional()
  @IsBoolean()
  showOnLanding?: boolean;

  @IsOptional()
  @IsBoolean()
  isHidden?: boolean;
}

@Controller('reviews')
export class ReviewsController {
  constructor(private readonly reviews: ReviewsService) {}

  /** Public: the reviews an admin picked for the landing page. */
  @Get('landing')
  @PublicCache(60)
  landing() {
    return this.reviews.landing();
  }

  @Get('mine')
  @UseGuards(AuthGuard('supabase'))
  mine(@Req() req: any) {
    return this.reviews.listMine(req.user.id);
  }

  @Post()
  @UseGuards(AuthGuard('supabase'))
  create(@Req() req: any, @Body() dto: CreateReviewDto) {
    return this.reviews.create(req.user.id, dto);
  }
}

@Controller('admin/reviews')
@UseGuards(AuthGuard('supabase'), RolesGuard)
@Roles('admin', 'super_admin')
export class AdminReviewsController {
  constructor(private readonly reviews: ReviewsService) {}

  @Get()
  list(@Query() query: AdminReviewQueryDto) {
    return this.reviews.adminList(query);
  }

  @Patch(':id')
  update(@Param('id', new ParseUUIDPipe()) id: string, @Body() dto: UpdateReviewDto) {
    return this.reviews.adminUpdate(id, dto);
  }
}
