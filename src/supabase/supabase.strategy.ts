import { Injectable, UnauthorizedException } from '@nestjs/common';
import { PassportStrategy } from '@nestjs/passport';
import { ExtractJwt, Strategy } from 'passport-jwt';
import { passportJwtSecret } from 'jwks-rsa';
import { SupabaseService } from './supabase.service.js';

@Injectable()
export class SupabaseStrategy extends PassportStrategy(Strategy, 'supabase') {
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

    super({
      jwtFromRequest: ExtractJwt.fromAuthHeaderAsBearerToken(),
      ignoreExpiration: false,
      algorithms: ['ES256'],
      audience: 'authenticated',
      issuer: `${supabaseUrl}/auth/v1`,
      secretOrKeyProvider: passportJwtSecret({
        cache: true,
        rateLimit: true,
        jwksRequestsPerMinute: 5,
        jwksUri,
      }),
    });
  }

  async validate(payload: any) {
    if (!payload?.sub || typeof payload.sub !== 'string') {
      throw new UnauthorizedException();
    }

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
