import { ValidationPipe, type INestApplication } from '@nestjs/common';
import type { CorsOptions } from '@nestjs/common/interfaces/external/cors-options.interface';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';

export interface ConfigureAppOptions {
  swagger?: boolean;
}

export function buildCorsOptions(): CorsOptions {
  const configured = (process.env.CORS_ORIGINS ?? process.env.CORS_ORIGIN ?? '')
    .split(',')
    .map((origin) => origin.trim().replace(/\/+$/, ''))
    .filter(Boolean);

  const allowAll =
    process.env.NODE_ENV !== 'production' &&
    (configured.length === 0 || configured.includes('*'));

  const allowVercelPreviews = /^(1|true|yes)$/i.test(
    process.env.CORS_ALLOW_VERCEL_PREVIEWS ?? '',
  );

  if (allowAll) {
    console.warn(
      '[cors] CORS_ORIGINS is not set; allowing every browser origin. ' +
        'Set CORS_ORIGINS=https://admin.example.com,https://shop.example.com for production.',
    );
  } else if (configured.length === 0) {
    console.warn(
      '[cors] CORS_ORIGINS is empty in production; browser requests will be blocked. ' +
        'Set CORS_ORIGINS to your deployed frontend origins.',
    );
  }

  return {
    origin(origin, callback) {
      // Same-origin, curl, health checks and server-to-server calls send no Origin.
      if (!origin) return callback(null, true);

      const normalized = origin.replace(/\/+$/, '');
      const allowed =
        allowAll ||
        configured.includes(normalized) ||
        configured.includes('*') ||
        (allowVercelPreviews && /^https:\/\/[a-z0-9-]+\.vercel\.app$/i.test(normalized));

      if (allowed) return callback(null, true);
      return callback(null, false);
    },
    methods: ['GET', 'HEAD', 'POST', 'PATCH', 'PUT', 'DELETE', 'OPTIONS'],
    allowedHeaders: [
      'Authorization',
      'Content-Type',
      'Accept',
      'Origin',
      'X-Requested-With',
      'apikey',
      'x-client-info',
      'x-supabase-api-version',
    ],
    exposedHeaders: ['Content-Length', 'Content-Range'],
    // The console authenticates with a Bearer token, not cookies.
    credentials: false,
    maxAge: 86_400,
    optionsSuccessStatus: 204,
  };
}

export function configureApp(app: INestApplication, options: ConfigureAppOptions = {}) {
  const expressApp = app.getHttpAdapter().getInstance();
  expressApp.disable?.('x-powered-by');

  // Basic security headers for an API server.
  app.use((_req: any, res: any, next: any) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
    next();
  });

  // Behind Vercel's proxy the client address is in X-Forwarded-For; trust only
  // that one hop so req.ip is the real client and cannot be spoofed further.
  if (process.env.VERCEL || process.env.TRUST_PROXY === 'true') {
    app.getHttpAdapter().getInstance().set?.('trust proxy', 1);
  }

  // Lightweight in-memory rate limit (per IP, per server instance) to slow
  // down brute force. Costly actions also have per-user limits in the database.
  const windowMs = 60_000;
  const maxRequests = 300;
  const hits = new Map<string, { count: number; resetAt: number }>();
  app.use((req: any, res: any, next: any) => {
    const now = Date.now();
    const ip = req.ip ?? req.socket?.remoteAddress ?? 'unknown';
    let entry = hits.get(ip);

    if (!entry || entry.resetAt <= now) {
      entry = { count: 0, resetAt: now + windowMs };
      hits.set(ip, entry);
    }

    entry.count += 1;

    if (hits.size > 10_000) {
      for (const [key, value] of hits) {
        if (value.resetAt <= now) hits.delete(key);
      }
    }

    if (entry.count > maxRequests) {
      res.status(429).json({
        statusCode: 429,
        message: 'Too many requests, please try again later.',
      });
      return;
    }

    next();
  });

  app.useGlobalPipes(
    new ValidationPipe({
      whitelist: true,
      transform: true,
      forbidUnknownValues: true,
    }),
  );

  if (options.swagger) {
    const config = new DocumentBuilder()
      .setTitle('Seven Games shop ')
      .setDescription('Seven Games shop ')
      .setVersion('1.0')
      .addBearerAuth()
      .addTag('sevengameshop')
      .build();
    const documentFactory = () => SwaggerModule.createDocument(app, config);
    SwaggerModule.setup('api', app, documentFactory);
  }

  app.enableShutdownHooks();
  app.enableCors(buildCorsOptions());

  return app;
}
