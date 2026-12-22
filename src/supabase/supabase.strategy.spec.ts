import { describe, expect, it } from 'vitest';

import { createFakeSupabase } from '../testing/fake-supabase.js';
import { signedInWithGoogle, SupabaseStrategy } from './supabase.strategy.js';

process.env.SUPABASE_URL ??= 'https://example.supabase.co';

function strategy(users: any[]) {
  return new SupabaseStrategy(createFakeSupabase({ users }) as any);
}

const google = { app_metadata: { provider: 'google', providers: ['google'] } };
const email = { app_metadata: { provider: 'email', providers: ['email'] } };

describe('signedInWithGoogle', () => {
  it('reads the signed provider list', () => {
    expect(signedInWithGoogle(google)).toBe(true);
    expect(signedInWithGoogle({ app_metadata: { provider: 'email', providers: ['email', 'google'] } })).toBe(true);
    expect(signedInWithGoogle(email)).toBe(false);
    expect(signedInWithGoogle({})).toBe(false);
  });
});

describe('SupabaseStrategy.validate', () => {
  const active = { status: 'active', is_deleted: false, name: null, email: null };

  it('lets customers in with Google, including brand-new ones', async () => {
    const s = strategy([{ id: 'c1', role: 'customer', ...active }]);
    await expect(s.validate({ sub: 'c1', ...google })).resolves.toMatchObject({ id: 'c1' });
    await expect(s.validate({ sub: 'new-user', ...google })).resolves.toMatchObject({ id: 'new-user' });
  });

  it('turns away customers and new sign-ups using email and password', async () => {
    const s = strategy([{ id: 'c2', role: 'customer', ...active }]);
    await expect(s.validate({ sub: 'c2', ...email })).rejects.toThrow('sign in with Google');
    await expect(s.validate({ sub: 'stranger', ...email })).rejects.toThrow('sign in with Google');
  });

  it('still lets staff use email and password', async () => {
    const s = strategy([
      { id: 'a1', role: 'admin', ...active },
      { id: 's1', role: 'super_admin', ...active },
    ]);
    await expect(s.validate({ sub: 'a1', ...email })).resolves.toMatchObject({ id: 'a1' });
    await expect(s.validate({ sub: 's1', ...email })).resolves.toMatchObject({ id: 's1' });
  });
});
