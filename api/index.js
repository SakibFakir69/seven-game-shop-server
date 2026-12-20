// Vercel serverless entry point. The NestJS app is compiled by `npm run build`
// into `dist/` and reused across warm invocations.
import 'reflect-metadata';
import { NestFactory } from '@nestjs/core';

import { AppModule } from '../dist/app.module.js';
import { configureApp } from '../dist/app.setup.js';

let appPromise;

async function getExpressApp() {
  if (!appPromise) {
    appPromise = (async () => {
      const app = await NestFactory.create(AppModule, {
        rawBody: true,
        logger: ['error', 'warn'],
      });
      configureApp(app);
      await app.init();
      return app.getHttpAdapter().getInstance();
    })().catch((error) => {
      appPromise = undefined;
      throw error;
    });
  }
  return appPromise;
}

export default async function handler(req, res) {
  const expressApp = await getExpressApp();
  return expressApp(req, res);
}
