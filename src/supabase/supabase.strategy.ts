import { Injectable, UnauthorizedException } from '@nestjs/common';
import type { Request } from 'express';
import { createRemoteJWKSet, jwtVerify, type JWTPayload } from 'jose';
import passport from 'passport';

import { SupabaseService } from './supabase.service.js';

interface SupabaseJwtPayload extends JWTPayload {
  sub?: string;
  email?: string;
  role?: string;
  user_metadata?: unknown;
}

/**
 * Verifies Supabase access tokens against the project's JWKS using `jose`.
 *
 * `jose` is ESM-only, so we deliberately avoid `passport-jwt`/`jwks-rsa`
 * (which `require()` it and crash on serverless runtimes that disallow
 * requiring ES modules).
 */
@Injectable()
export class SupabaseStrategy implements passport.Strategy {
  name = 'supabase';
  private readonly jwks: ReturnType<typeof createRemoteJWKSet>;
  private readonly issuer: string;

  // Assigned per-request by passport before `authenticate` is called.
  declare success: (user: unknown, info?: unknown) => void;
  declare fail: (challenge: unknown, status?: number) => void;
  declare error: (err: Error) => void;

  constructor(private readonly supabase: SupabaseService) {
    const supabaseUrl = process.env.SUPABASE_URL?.replace(/\/+$/, '');
    const jwksUri =
      process.env.SUPABASE_JWKS_URL ??
      (supabaseUrl
        ? `${supabaseUrl}/auth/v1/.well-known/jwks.json`
        : undefined);

    if (!supabaseUrl || !jwksUri) {
      throw new Error('SUPABASE_URL is not set');
    }

    this.issuer = `${supabaseUrl}/auth/v1`;
    this.jwks = createRemoteJWKSet(new URL(jwksUri));
    passport.use('supabase', this);
  }

  authenticate(req: Request): void {
    const header = req.headers.authorization;
    const token = header?.startsWith('Bearer ') ? header.slice(7).trim() : '';

    if (!token) {
      this.fail('Unauthorized', 401);
      return;
    }

    this.verify(token).then(
      (user) => this.success(user),
      (error: unknown) => {
        const message =
          error instanceof UnauthorizedException
            ? error.message
            : 'Unauthorized';
        this.fail(message, 401);
      },
    );
  }

  private async verify(token: string) {
    let payload: SupabaseJwtPayload;
    try {
      const result = await jwtVerify(token, this.jwks, {
        algorithms: ['ES256'],
        audience: 'authenticated',
        issuer: this.issuer,
        requiredClaims: ['sub'],
      });
      payload = result.payload as SupabaseJwtPayload;
    } catch {
      throw new UnauthorizedException();
    }

    if (!payload?.sub || typeof payload.sub !== 'string') {
      throw new UnauthorizedException();
    }

    return this.validate(payload);
  }

  async validate(payload: SupabaseJwtPayload) {
    // Fail closed for deactivated/deleted accounts. A missing profile row is
    // allowed so brand-new users can still complete POST /users/sync.
    const { data, error } = await this.supabase.client
      .from('users')
      .select('is_deleted, status')
      .eq('id', payload.sub)
      .maybeSingle();

    if (error) {
      throw new UnauthorizedException('Account validation failed');
    }

    if (data && (data.is_deleted || data.status !== 'active')) {
      throw new UnauthorizedException('This account has been deactivated.');
    }

    return {
      id: payload.sub,
      email: payload.email,
      role: payload.role,
      user_metadata: payload.user_metadata, // carries Google name/avatar/picture
    };
  }
}
