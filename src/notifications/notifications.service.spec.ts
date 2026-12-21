import { createFakeSupabase, type Row } from '../testing/fake-supabase.js';
import { NotificationsService } from './notifications.service.js';

const U1 = '11111111-1111-4111-8111-111111111111';
const U2 = '22222222-2222-4222-8222-222222222222';
const row = (id: string, extra: Row = {}): Row => ({
  id, title: id, message: 'm', type: 'info', audience: 'all', channel: 'in_app', status: 'sent',
  user_id: null, scheduled_at: null, sent_at: `2026-12-01T00:00:0${id.length}Z`, created_at: '2026-12-01T00:00:00Z', ...extra,
});

function build(notifications: Row[], failOn?: (table: string) => boolean) {
  const db: Record<string, Row[]> = { notifications, notification_reads: [], user_settings: [] };
  return { db, service: new NotificationsService(createFakeSupabase(db, { failOn })) };
}
const ids = (result: { data: any[] }) => result.data.map((item) => item.id).toSorted();

describe('NotificationsService personal notifications', () => {
  it('shows a personal notification only to its owner', async () => {
    const { service } = build([row('all')]);
    await service.notifyUser(U1, { title: 'Delivered', message: 'Done', orderId: 'o1' });

    expect((await service.listForCustomer(U1)).data).toHaveLength(2);
    expect(ids(await service.listForCustomer(U2))).toEqual(['all']);
    expect(await service.unreadCountFor(U2)).toBe(1);
  });

  it('does not let another customer mark it as read', async () => {
    const { service } = build([row('mine', { audience: 'user', user_id: U1 })]);
    await expect(service.markRead(U2, 'mine')).rejects.toMatchObject({ status: 404 });
    await expect(service.markRead(U1, 'mine')).resolves.toMatchObject({ unread_count: 0 });
  });

  it('keeps personal notifications out of the admin list and stats', async () => {
    const { service } = build([row('all'), row('mine', { audience: 'user', user_id: U1 })]);
    const result = await service.list();
    expect(ids(result)).toEqual(['all']);
    expect(result.stats).toMatchObject({ total: 1, sent: 1 });
  });

  it('never breaks the caller when saving fails', async () => {
    const { service } = build([], () => true);
    await expect(service.notifyUser(U1, { title: 'a', message: 'b' })).resolves.toBeUndefined();
  });
});

describe('NotificationsService scheduling and channels', () => {
  const past = new Date(Date.now() - 60_000).toISOString();
  const future = new Date(Date.now() + 3_600_000).toISOString();

  it('delivers scheduled notifications once they are due', async () => {
    const { db, service } = build([
      row('due', { status: 'scheduled', scheduled_at: past, sent_at: null }),
      row('later', { status: 'scheduled', scheduled_at: future, sent_at: null }),
    ]);
    expect(ids(await service.listForCustomer(U1))).toEqual(['due']);
    expect(db.notifications[0].sent_at).toBeTruthy();
    expect(db.notifications[1].status).toBe('scheduled');
  });

  it.each(['email', 'push'] as const)('refuses to pretend that %s was sent', async (channel) => {
    const { db, service } = build([row('draft', { status: 'draft', channel, sent_at: null })]);
    await expect(service.send('draft')).rejects.toMatchObject({ status: 400 });
    await expect(service.update('draft', { status: 'sent' })).rejects.toMatchObject({ status: 400 });
    await expect(service.create({ title: 't', message: 'm', channel, status: 'sent' }, 'a')).rejects.toMatchObject({ status: 400 });
    expect(db.notifications).toHaveLength(1);
    expect(db.notifications[0].status).toBe('draft');
  });

  it('finds Bangla text', async () => {
    const { service } = build([row('a', { title: 'ঈদ অফার' }), row('b')]);
    expect(ids(await service.list({ search: 'অফার' }))).toEqual(['a']);
  });

  it('marks everything visible as read', async () => {
    const { service } = build([row('a'), row('bb')]);
    await service.markAllRead(U1);
    const result = await service.listForCustomer(U1);
    expect(result.unread_count).toBe(0);
    expect(result.data.every((item: any) => item.is_read)).toBe(true);
  });
});
