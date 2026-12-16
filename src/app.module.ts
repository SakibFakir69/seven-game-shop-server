import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';

import { UsersModule } from './users/users.module.js';
import { AuthModule } from './auth/auth.module.js';
import { AdminModule } from './admin/admin.module.js';
import { ConfigModule } from '@nestjs/config';
import { BannerModule } from './banner/banner.module.js';

@Module({
  
  
 
  imports: [ UsersModule, AuthModule, ProductsModule, OrdersModule, AdminModule,
    ConfigModule.forRoot({isGlobal:true}),
    BannerModule
  ],

})
export class AppModule {}
