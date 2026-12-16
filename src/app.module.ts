import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';

import { UsersModule } from './users/users.module.js';
import { AuthModule } from './auth/auth.module.js';
import { AdminModule } from './admin/admin.module.js';
import { OrderModule } from './orders/orders.module.js';
import { BannersModule } from './banner/banner.module.js';
import { SupabaseModule } from './supabase/supabase.module.js';
import { GamesModule } from './games/games.module.js';
import { PackagesModule } from './packages/packages.module.js';
import { PaymentsModule } from './payments/payments.module.js';
import { CustomersModule } from './customers/customers.module.js';
import { SupportModule } from './support/support.module.js';
import { PinsModule } from './pins/pins.module.js';
import { ReportsModule } from './reports/reports.module.js';
import { ActivityModule } from './common/activity/activity.module.js';
import { DashboardModule } from './dashboard/dashboard.module.js';
import { CouponsModule } from './coupons/coupons.module.js';
import { NotificationsModule } from './notifications/notifications.module.js';
import { SettingsModule } from './settings/settings.module.js';
import { FinanceModule } from './finance/finance.module.js';
import { AdminUsersModule } from './admin-users/admin-users.module.js';

@Module({
  imports: [
    ConfigModule.forRoot({ isGlobal: true }),
    SupabaseModule,
    ActivityModule,
    UsersModule,
    AuthModule,
    AdminModule,
    OrderModule,
    BannersModule,
    GamesModule,
    PackagesModule,
    PaymentsModule,
    CustomersModule,
    SupportModule,
    PinsModule,
    ReportsModule,
    DashboardModule,
    CouponsModule,
    NotificationsModule,
    SettingsModule,
    FinanceModule,
    AdminUsersModule,
  ],
})
export class AppModule {}
