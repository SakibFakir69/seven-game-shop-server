import { Module } from '@nestjs/common';
import { AppController } from './app.controller.js';
import { AppService } from './app.service.js';

import { UsersModule } from './users/users.module.js';
import { AuthModule } from './auth/auth.module.js';
import { ProductsModule } from './products/products.module.js';
import { OrdersModule } from './orders/orders.module.js';
import { AdminModule } from './admin/admin.module.js';
import { ConfigModule } from '@nestjs/config';
import { configDotenv } from 'dotenv';
@Module({
  
  
  controllers: [AppController],
  providers: [AppService],
  imports: [ UsersModule, AuthModule, ProductsModule, OrdersModule, AdminModule,
    ConfigModule.forRoot({isGlobal:true})
  ],

})
export class AppModule {}
