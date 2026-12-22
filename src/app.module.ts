import { APP_INTERCEPTOR } from '@nestjs/core';
import { StripSecretsInterceptor } from './common/strip-secrets.interceptor.js';

import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';

import { UsersModule } from './users/users.module.js';
import { AuthModule } from './auth/auth.module.js';
import { AdminModule } from './admin/admin.module.js';
import { AdminUsersModule } from './admin-users/admin-users.module.js';
import { BannersModule } from './banner/banner.module.js';
import { ReviewsModule } from './reviews/reviews.module.js';
import { ActivityModule } from './common/activity/activity.module.js';
import { CronModule } from './cron/cron.module.js';
import { CouponsModule } from './coupons/coupons.module.js';
import { CustomersModule } from './customers/customers.module.js';
import { DashboardModule } from './dashboard/dashboard.module.js';
import { FinanceModule } from './finance/finance.module.js';
import { GamesModule } from './games/games.module.js';
import { NotificationsModule } from './notifications/notifications.module.js';
import { OrdersModule } from './orders/orders.module.js';
import { PackagesModule } from './packages/packages.module.js';
import { PaymentsModule } from './payments/payments.module.js';
import { PlayersModule } from './players/players.module.js';
import { PricingModule } from './pricing/pricing.module.js';
import { ReportsModule } from './reports/reports.module.js';
import { SettingsModule } from './settings/settings.module.js';
import { SupabaseModule } from './supabase/supabase.module.js';
import { SupportModule } from './support/support.module.js';

@Module({
  imports: [
    ConfigModule.forRoot({ isGlobal: true }),

    // Core modules
    SupabaseModule,
    AuthModule,
    UsersModule,

    // Admin modules
    AdminModule,
    AdminUsersModule,
    DashboardModule,
    ActivityModule,

    // Store modules
    GamesModule,
    PackagesModule,
    PlayersModule,
    CouponsModule,
    CustomersModule,

    // Order and payment modules
    OrdersModule,
    PaymentsModule,
    FinanceModule,

    // Supplier pricing / auto top-up
    PricingModule,
    CronModule,

    // Other admin modules
    BannersModule,
    ReviewsModule,
    NotificationsModule,
    ReportsModule,
    SettingsModule,
    SupportModule,
  ],
  providers: [{ provide: APP_INTERCEPTOR, useClass: StripSecretsInterceptor }],
})
export class AppModule {}
