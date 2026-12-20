import { NestFactory } from '@nestjs/core';

import { AppModule } from './app.module.js';
import { configureApp } from './app.setup.js';

async function bootstrap() {
  const app = await NestFactory.create(AppModule, { rawBody: true });
  configureApp(app, { swagger: process.env.NODE_ENV !== 'production' });
  await app.listen(process.env.PORT ?? 5000, '0.0.0.0');
}

await bootstrap();
