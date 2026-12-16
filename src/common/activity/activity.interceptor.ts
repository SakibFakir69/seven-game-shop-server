import {
  CallHandler,
  ExecutionContext,
  Injectable,
  NestInterceptor,
} from '@nestjs/common';
import { Observable, tap } from 'rxjs';

import { ActivityService } from './activity.service.js';

const SENSITIVE_KEYS = /password|token|secret|authorization|cookie/i;

function redact(value: unknown, depth = 0): unknown {
  if (depth > 4) return '[truncated]';
  if (Array.isArray(value)) return value.slice(0, 20).map((item) => redact(item, depth + 1));
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      if (SENSITIVE_KEYS.test(key)) {
        out[key] = '[redacted]';
      } else if (typeof item === 'string' && item.length > 500) {
        out[key] = `${item.slice(0, 500)}…`;
      } else {
        out[key] = redact(item, depth + 1);
      }
    }
    return out;
  }
  return value;
}

function entityTypeFromUrl(url: string): { entityType: string | null; entityId: string | null } {
  const path = url.split('?')[0] ?? '';
  const segments = path.split('/').filter(Boolean); // e.g. admin/orders/:id/confirm
  if (segments[0] !== 'admin') return { entityType: null, entityId: null };
  const entityType = segments[1] ?? null;
  const uuidLike = segments.slice(2).find((part) =>
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(part),
  );
  const entityId =
    uuidLike ??
    (segments[2] && !['reorder', 'summary', 'batches', 'accounts', 'transactions', 'check-trx', 'duplicates'].includes(segments[2])
      ? segments[2]
      : null);
  return { entityType, entityId };
}

@Injectable()
export class ActivityInterceptor implements NestInterceptor {
  constructor(private readonly activity: ActivityService) {}

  intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
    const req = context.switchToHttp().getRequest();
    const method = String(req.method ?? 'GET').toUpperCase();
    const url = String(req.originalUrl ?? req.url ?? '');
    const isMutation = ['POST', 'PATCH', 'PUT', 'DELETE'].includes(method);
    const isAdmin = url.startsWith('/admin');
    if (!isMutation || !isAdmin || !req.user?.id) {
      return next.handle();
    }

    const { entityType, entityId } = entityTypeFromUrl(url);
    const body = req.body && typeof req.body === 'object' ? (req.body as Record<string, unknown>) : {};
    const redactedBody = redact(body) as Record<string, unknown>;
    const action = `${method} ${url.split('?')[0]}`;
    const startedAt = Date.now();

    return next.handle().pipe(
      tap({
        next: (result) => {
          const resultId =
            entityId ??
            (result && typeof result === 'object'
              ? ((result as Record<string, unknown>).id as string | undefined) ?? null
              : null);
          void this.activity.logSafe({
            actorId: req.user.id,
            actorName: req.user.name ?? null,
            actorEmail: req.user.email ?? null,
            actorRole: req.user.role ?? null,
            action,
            entityType,
            entityId: resultId ? String(resultId) : null,
            description: `${method} ${url.split('?')[0]} completed in ${Date.now() - startedAt}ms`,
            metadata: {
              body: Object.keys(redactedBody).length ? redactedBody : undefined,
              params: req.params && Object.keys(req.params).length ? req.params : undefined,
              query: req.query && Object.keys(req.query).length ? req.query : undefined,
            },
            ip: req.ip ?? req.socket?.remoteAddress ?? null,
          });
        },
      }),
    );
  }
}
