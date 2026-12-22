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
  app_metadata?: { provider?: unknown; providers?: unknown };
  amr?: unknown;
}

/** How this session was signed in ("password", "oauth", ...), from the signed token. */
export function sessionMethods(payload: SupabaseJwtPayload): string[] {
  if (!Array.isArray(payload.amr)) return [];
  return payload.amr
    .map((entry) =>
      typeof entry === 'string'
        ? entry
        : entry && typeof entry === 'object'
          ? (entry as { method?: unknown }).method
          : undefined,
    )
    .filter((method): method is string => typeof method === 'string');
}

const STAFF_ROLES = new Set(['admin', 'super_admin']);

/**
 * Customers sign in with Google only. Email/password stays for staff, who
 * are created by a super admin. `app_metadata` is set by Supabase Auth and
 * signed into the token, so users cannot change it.
 */
export function signedInWithGoogle(payload: SupabaseJwtPayload): boolean {
  const meta = payload.app_metadata;
  if (!meta || typeof meta !== 'object') return false;
  const providers = Array.isArray(meta.providers) ? meta.providers : [];
  return meta.provider === 'google' || providers.includes('google');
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
    // The same row carries the role, so RolesGuard needs no second query.
    const profile = await loadProfile(this.supabase, payload.sub!);

    if (profile && (profile.is_deleted || profile.status !== 'active')) {
      throw new UnauthorizedException('This account has been deactivated.');
    }
    if (!STAFF_ROLES.has(profile?.role ?? '') && !signedInWithGoogle(payload)) {
      throw new UnauthorizedException('Please sign in with Google.');
    }

    return {
      id: payload.sub,
      email: payload.email,
      role: payload.role,
      user_metadata: payload.user_metadata, // carries Google name/avatar/picture
      provider: signedInWithGoogle(payload) ? 'google' : 'email',
      authMethods: sessionMethods(payload),
      profile,
    };
  }
}

export interface AuthProfile {
  role: string | null;
  status: string | null;
  is_deleted: boolean;
  name: string | null;
  email: string | null;
}

/**
 * A short per-instance cache of each user's profile row. Every signed-in
 * request needs it, and a warm serverless instance often serves the same
 * user many times a minute. A block or role change takes effect within
 * PROFILE_TTL_MS.
 */
const PROFILE_TTL_MS = 15_000;
const profiles = new Map<string, { at: number; profile: AuthProfile | null }>();

async function loadProfile(
  supabase: SupabaseService,
  userId: string,
): Promise<AuthProfile | null> {
  const now = Date.now();
  const cached = profiles.get(userId);
  if (cached && now - cached.at < PROFILE_TTL_MS) return cached.profile;

  const { data, error } = await supabase.client
    .from('users')
    .select('role, status, is_deleted, name, email')
    .eq('id', userId)
    .maybeSingle();
  if (error) throw new UnauthorizedException('Account validation failed');

  const profile = (data as AuthProfile | null) ?? null;
  // A missing row is not cached: the user may be signing up right now.
  if (profile) {
    if (profiles.size > 5000) profiles.clear();
    profiles.set(userId, { at: now, profile });
  }
  return profile;
}

/** Drops a cached profile, after an admin changes the user's role or status. */
export function forgetProfile(userId: string): void {
  profiles.delete(userId);
}
