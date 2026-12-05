import { Module } from '@nestjs/common';
import { AppController } from './app.controller.js';
import { AppService } from './app.service.js';

import { UsersModule } from './users/users.module.js';
import { AuthModule } from './auth/auth.module.js';
import { ProductsModule } from './products/products.module.js';
import { OrdersModule } from './orders/orders.module.js';


@Module({
  
  controllers: [AppController],
  providers: [AppService],
  imports: [ UsersModule, AuthModule, ProductsModule, OrdersModule],

})
export class AppModule {}
