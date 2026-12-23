import { ServiceUnavailableException } from '@nestjs/common';
import { describe, expect, it } from 'vitest';

import { createFakeSupabase, type Row } from '../testing/fake-supabase.js';
import { OrderService } from '../orders/orders.service.js';
import { DEFAULT_MAINTENANCE_MESSAGE, SettingsService } from './settings.service.js';

function settingsWith(row: Row | null) {
  const db: Record<string, Row[]> = { admin_settings: row ? [row] : [] };
  return { db, service: new SettingsService(createFakeSupabase(db) as any) };
}

describe('maintenance mode', () => {
  it('is off when nothing is saved', async () => {
    const { service } = settingsWith(null);
    await expect(service.storeStatus()).resolves.toEqual({ maintenance: false, message: null });
    await expect(service.assertStoreOpen()).resolves.toBeUndefined();
  });

  it('shows the admin message, or a default one', async () => {
    const custom = settingsWith({ id: 1, maintenance_mode: true, maintenance_message: ' Back at 9 pm ' });
    await expect(custom.service.storeStatus()).resolves.toEqual({ maintenance: true, message: 'Back at 9 pm' });

    const blank = settingsWith({ id: 1, maintenance_mode: true, maintenance_message: null });
    await expect(blank.service.storeStatus()).resolves.toEqual({
      maintenance: true,
      message: DEFAULT_MAINTENANCE_MESSAGE,
    });
  });

  it('stops new orders with the message', async () => {
    const { db, service: settings } = settingsWith({ id: 1, maintenance_mode: true, maintenance_message: 'Back soon' });
    const orders = new OrderService(createFakeSupabase({ ...db, orders: [] }) as any, undefined, undefined, undefined, settings);
    const attempt = orders.createPending({ packageId: 'p1', playerId: '1' } as any, 'u1');
    await expect(attempt).rejects.toBeInstanceOf(ServiceUnavailableException);
    await expect(attempt).rejects.toThrow('Back soon');
  });

  it('is picked up at once when an admin switches it', async () => {
    const { db, service } = settingsWith({ id: 1, maintenance_mode: false });
    await expect(service.storeStatus()).resolves.toMatchObject({ maintenance: false });
    db.admin_settings[0].maintenance_mode = true;
    await service.update({ maintenanceMode: true }, 'admin-1');
    await expect(service.storeStatus()).resolves.toMatchObject({ maintenance: true });
  });
});
