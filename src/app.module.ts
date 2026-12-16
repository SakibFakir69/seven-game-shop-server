import { Module } from '@nestjs/common';

import { UsersModule } from './users/users.module.js';
import { AuthModule } from './auth/auth.module.js';
import { AdminModule } from './admin/admin.module.js';
import { ConfigModule } from '@nestjs/config';
import { BannersModule } from './banner/banner.module.js';
import { OrdersModule } from './orders/orders.module.js';


@Module({
  
  
 
  imports: [ UsersModule, AuthModule,  OrdersModule, AdminModule,
    ConfigModule.forRoot({isGlobal:true}),
    BannersModule
  ],

})
export class AppModule {}
