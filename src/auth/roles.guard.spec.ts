import { describe, expect, it } from 'vitest';

import { sessionMethods } from '../supabase/supabase.strategy.js';
import { RolesGuard } from './roles.guard.js';

function context(user: any) {
  return {
    getHandler: () => undefined,
    getClass: () => undefined,
    switchToHttp: () => ({ getRequest: () => ({ user }) }),
  } as any;
}

const reflector = { getAllAndOverride: () => ['admin', 'super_admin'] } as any;
const profile = { role: 'admin', status: 'active', is_deleted: false, name: 'Ops', email: 'ops@example.com' };

describe('sessionMethods', () => {
  it('reads how the session was signed in', () => {
    expect(sessionMethods({ amr: [{ method: 'password', timestamp: 1 }] })).toEqual(['password']);
    expect(sessionMethods({ amr: ['oauth'] })).toEqual(['oauth']);
    expect(sessionMethods({})).toEqual([]);
  });
});

describe('RolesGuard', () => {
  const guard = new RolesGuard(reflector);

  it('lets an admin in with an email and password session', async () => {
    await expect(guard.canActivate(context({ id: 'a1', profile, authMethods: ['password'] }))).resolves.toBe(true);
  });

  it('refuses an admin session that came from Google', async () => {
    await expect(guard.canActivate(context({ id: 'a1', profile, authMethods: ['oauth'] }))).rejects.toThrow(
      'email and password',
    );
  });

  it('still refuses customers', async () => {
    await expect(
      guard.canActivate(context({ id: 'c1', profile: { ...profile, role: 'customer' }, authMethods: ['password'] })),
    ).rejects.toThrow('Insufficient role');
  });
});
