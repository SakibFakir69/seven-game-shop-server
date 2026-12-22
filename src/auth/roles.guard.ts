import { Injectable, CanActivate, ExecutionContext, ForbiddenException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { getSupabaseAdmin } from '../supabase/supabase-admin.util.js';
import { ROLES_KEY } from './roles.decorator.js';

@Injectable()
export class RolesGuard implements CanActivate {
  constructor(private readonly reflector: Reflector) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const requiredRoles = this.reflector.getAllAndOverride<string[]>(ROLES_KEY, [
      context.getHandler(),
      context.getClass(),
    ]);

    if (!requiredRoles || requiredRoles.length === 0) {
      return true;
    }

    const req = context.switchToHttp().getRequest();
    const userId = req.user?.id;

    if (!userId) {
      throw new ForbiddenException('Not authenticated');
    }

    // The auth strategy already loaded this row; read it only when missing.
    let data = req.user?.profile ?? null;
    let error: unknown = null;
    if (!data) {
      const result = await getSupabaseAdmin()
        .from('users')
        .select('role, status, is_deleted, name, email')
        .eq('id', userId)
        .maybeSingle();
      data = result.data;
      error = result.error;
    }

    if (error || !data || data.is_deleted || data.status !== 'active') {
      throw new ForbiddenException('User not found');
    }

    // super_admin inherits every admin capability, but endpoints explicitly
    // restricted to super_admin remain super_admin-only.
    const allowed =
      data.role === 'super_admin'
        ? requiredRoles.some((role) => role === 'admin' || role === 'super_admin')
        : requiredRoles.includes(data.role);

    if (!allowed) {
      throw new ForbiddenException('Insufficient role');
    }

    // The admin console signs in with email and password only. A staff
    // member who signed in to the shop with Google cannot use that session
    // for admin work.
    const methods: unknown = req.user?.authMethods;
    if (!Array.isArray(methods) || !methods.includes('password')) {
      throw new ForbiddenException('Sign in to the admin console with your email and password.');
    }

    // Expose the verified profile for downstream interceptors/logging.
    req.user.role = data.role;
    req.user.name = data.name;
    req.user.email = data.email ?? req.user.email;

    return true;
  }
}
