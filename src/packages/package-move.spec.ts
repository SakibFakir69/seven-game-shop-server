import { describe, expect, it } from 'vitest';

import { createFakeSupabase } from '../testing/fake-supabase.js';
import { PackagesService } from './packages.service.js';

function setup() {
  const db = {
    packages: [
      { id: 'sup', game_id: 'ff', name: '115 Diamonds', supplier_product_key: 'topup/free-fire/bd/115' },
      { id: 'own', game_id: 'ff', name: 'Hand made', supplier_product_key: null },
    ],
  };
  return { db, service: new PackagesService(createFakeSupabase(db) as any) };
}

describe('PackagesService.update game change', () => {
  it('refuses to move a supplier package to another game', async () => {
    const { db, service } = setup();
    await expect(service.update('sup', { gameId: 'mlbb' } as any)).rejects.toThrow(/cannot be moved to another game/);
    expect(db.packages[0].game_id).toBe('ff');
  });

  it('still saves a supplier package when its game stays the same', async () => {
    const { db, service } = setup();
    await service.update('sup', { gameId: 'ff', name: '115 Diamonds BD' } as any);
    expect(db.packages[0]).toMatchObject({ game_id: 'ff', name: '115 Diamonds BD' });
  });

  it('lets a hand-made package change game', async () => {
    const { db, service } = setup();
    await service.update('own', { gameId: 'mlbb' } as any);
    expect(db.packages[1].game_id).toBe('mlbb');
  });
});
