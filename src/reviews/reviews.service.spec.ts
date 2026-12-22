import { describe, expect, it } from 'vitest';

import { createFakeSupabase } from '../testing/fake-supabase.js';
import { publicName, ReviewsService } from './reviews.service.js';

function build(extra: Record<string, any[]> = {}) {
  const db: Record<string, any[]> = {
    users: [
      { id: 'u1', name: 'Rafsan Ahmed', email: 'r@example.com' },
      { id: 'u2', name: 'Nusrat', email: 'n@example.com' },
    ],
    games: [{ id: 'g1', name: 'Free Fire' }],
    orders: [
      { id: 'o1', user_id: 'u1', status: 'delivered', game_id: 'g1', order_number: 'SGS-1' },
      { id: 'o2', user_id: 'u1', status: 'pending', game_id: 'g1', order_number: 'SGS-2' },
      { id: 'o3', user_id: 'u2', status: 'delivered', game_id: 'g1', order_number: 'SGS-3' },
    ],
    reviews: [],
    ...extra,
  };
  return { db, service: new ReviewsService(createFakeSupabase(db) as any) };
}

describe('publicName', () => {
  it('shows a first name and last initial only', () => {
    expect(publicName('Rafsan Ahmed')).toBe('Rafsan A.');
    expect(publicName('Nusrat')).toBe('Nusrat');
    expect(publicName('  ')).toBe('Verified customer');
  });
});

describe('ReviewsService', () => {
  it('lets a customer review a delivered order once, off the landing page', async () => {
    const { db, service } = build();
    const review = await service.create('u1', { orderId: 'o1', rating: 5, comment: '  Fast   delivery!  ' });
    expect(review).toMatchObject({ order_id: 'o1', rating: 5, comment: 'Fast delivery!' });
    expect(db.reviews[0]).toMatchObject({ show_on_landing: false, is_hidden: false, game_id: 'g1' });

    await expect(service.create('u1', { orderId: 'o1', rating: 4, comment: 'Again' })).rejects.toThrow(
      'already reviewed',
    );
  });

  it('refuses orders that are not delivered or not theirs', async () => {
    const { service } = build();
    await expect(service.create('u1', { orderId: 'o2', rating: 5, comment: 'Great' })).rejects.toThrow(
      'once it is delivered',
    );
    await expect(service.create('u1', { orderId: 'o3', rating: 5, comment: 'Great' })).rejects.toThrow(
      'Order not found',
    );
    await expect(service.create('u1', { orderId: 'o1', rating: 6, comment: 'Great' })).rejects.toThrow('1 to 5');
    await expect(service.create('u1', { orderId: 'o1', rating: 5, comment: 'ok' })).rejects.toThrow('characters');
  });

  it('shows only reviews the admin picked, with short names and the real average', async () => {
    const { service } = build({
      reviews: [
        { id: 'r1', user_id: 'u1', order_id: 'o1', game_id: 'g1', rating: 5, comment: 'Picked', show_on_landing: true, is_hidden: false, created_at: '2026-12-20T00:00:00Z' },
        { id: 'r2', user_id: 'u2', order_id: 'o3', game_id: 'g1', rating: 4, comment: 'Not picked', show_on_landing: false, is_hidden: false, created_at: '2026-12-21T00:00:00Z' },
        { id: 'r3', user_id: 'u2', order_id: 'o9', game_id: null, rating: 1, comment: 'Hidden', show_on_landing: true, is_hidden: true, created_at: '2026-12-21T00:00:00Z' },
      ],
    });
    const landing = await service.landing();
    expect(landing.reviews).toEqual([
      { id: 'r1', name: 'Rafsan A.', game: 'Free Fire', rating: 5, comment: 'Picked', created_at: '2026-12-20T00:00:00Z' },
    ]);
    // Hidden reviews do not count toward the average.
    expect(landing.summary).toEqual({ average: 4.5, count: 2 });
    expect(JSON.stringify(landing)).not.toContain('example.com');
  });

  it('admin can put a review on the landing page, and hiding takes it off', async () => {
    const { db, service } = build({
      reviews: [{ id: 'r1', user_id: 'u1', order_id: 'o1', game_id: 'g1', rating: 5, comment: 'Nice', show_on_landing: false, is_hidden: false }],
    });
    await service.adminUpdate('r1', { showOnLanding: true });
    expect(db.reviews[0]).toMatchObject({ show_on_landing: true, is_hidden: false });
    await service.adminUpdate('r1', { isHidden: true });
    expect(db.reviews[0]).toMatchObject({ show_on_landing: false, is_hidden: true });

    const list = await service.adminList({ filter: 'hidden' });
    expect(list.data[0]).toMatchObject({ customer_name: 'Rafsan Ahmed', order_number: 'SGS-1', game_name: 'Free Fire' });
    await expect(service.adminUpdate('missing', { isHidden: false })).rejects.toThrow('Review not found');
  });
});
