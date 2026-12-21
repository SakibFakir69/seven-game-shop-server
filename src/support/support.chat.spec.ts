import { createFakeSupabase, type Row } from '../testing/fake-supabase.js';
import { SupportService } from './support.service.js';

function build(ticket: Row = {}, options: { failOn?: (table: string, mode: string) => boolean } = {}) {
  const db: Record<string, Row[]> = {
    support_tickets: [
      {
        id: 't1', user_id: 'u1', subject: 'Help', message: 'first', status: 'open', admin_reply: null, replied_by: null,
        customer_unread: false, admin_unread: true, last_message_at: '2026-12-01T00:00:00Z', created_at: '2026-12-01T00:00:00Z',
        ...ticket,
      },
    ],
    support_messages: [
      { id: 'm1', ticket_id: 't1', sender_id: 'u1', sender_role: 'customer', body: 'first', created_at: '2026-12-01T00:00:00Z' },
    ],
  };
  const notifyUser = vi.fn(async (_userId: string, _input: any) => undefined);
  const service = new SupportService(createFakeSupabase(db, options), { notifyUser } as any);
  return { db, ticket: db.support_tickets[0], service, notifyUser };
}

describe('Support chat', () => {
  it('keeps the conversation open after an admin reply', async () => {
    const { ticket, service } = build();
    await service.reply('t1', 'admin-1', { reply: 'Checking' });
    expect(ticket).toMatchObject({ status: 'in_progress', customer_unread: true, admin_unread: false });
  });

  it('honours an explicit status on reply', async () => {
    const { ticket, service } = build();
    await service.reply('t1', 'admin-1', { reply: 'Done', status: 'resolved' });
    expect(ticket.status).toBe('resolved');
  });

  it('notifies the customer once until they read the reply', async () => {
    const { notifyUser, service } = build();
    await service.reply('t1', 'admin-1', { reply: 'One' });
    await service.reply('t1', 'admin-1', { reply: 'Two' });
    expect(notifyUser).toHaveBeenCalledTimes(1);
    expect(notifyUser.mock.calls[0]).toMatchObject(['u1', { ticketId: 't1' }]);

    await service.listMessages('u1', 't1');
    await service.reply('t1', 'admin-1', { reply: 'Three' });
    expect(notifyUser).toHaveBeenCalledTimes(2);
  });

  it('reports an error instead of losing an admin reply', async () => {
    const { ticket, service } = build({}, { failOn: (table, mode) => table === 'support_messages' && mode === 'insert' });
    await expect(service.reply('t1', 'admin-1', { reply: 'Lost?' })).rejects.toMatchObject({ status: 500 });
    expect(ticket.admin_reply).toBeNull();
  });

  it('tracks unread on both sides', async () => {
    const { service } = build({ admin_unread: false });
    expect(await service.unreadForAdmin()).toBe(0);
    await service.sendMessage('u1', 't1', 'Hello?');
    expect(await service.unreadForAdmin()).toBe(1);
    await service.listMessagesAdmin('t1');
    expect(await service.unreadForAdmin()).toBe(0);

    await service.reply('t1', 'admin-1', { reply: 'Hi' });
    expect(await service.unreadForCustomer('u1')).toBe(1);
    expect(await service.unreadForCustomer('u2')).toBe(0);
    await service.listMessages('u1', 't1');
    expect(await service.unreadForCustomer('u1')).toBe(0);
  });

  it('returns only new messages when polling', async () => {
    const { service } = build();
    await service.reply('t1', 'admin-1', { reply: 'New' });
    const result = await service.listMessages('u1', 't1', '2026-12-01T00:00:00Z');
    expect(result.data.map((m) => m.body)).toEqual(['New']);
    expect((await service.listMessages('u1', 't1', '2099-01-01T00:00:00Z')).data).toEqual([]);
  });

  it('never shows admin account IDs to the customer', async () => {
    const { service } = build();
    await service.reply('t1', 'admin-1', { reply: 'Hi' });
    const visible = JSON.stringify([
      await service.getMine('u1', 't1'), await service.listMine('u1'), await service.listMessages('u1', 't1'),
    ]);
    expect(visible).not.toContain('admin-1');
  });

  it('lists the most recently active ticket first', async () => {
    const { db, service } = build();
    db.support_tickets.push({ ...db.support_tickets[0], id: 't2', created_at: '2026-12-05T00:00:00Z', last_message_at: '2026-12-05T00:00:00Z' });
    await service.sendMessage('u1', 't1', 'Newest');
    expect((await service.list()).data!.map((t: any) => t.id)).toEqual(['t1', 't2']);
  });

  it('limits message and ticket spam', async () => {
    const { db, service } = build();
    for (let i = 0; i < 10; i += 1) await service.sendMessage('u1', 't1', `m${i}`);
    await expect(service.sendMessage('u1', 't1', 'too many')).rejects.toMatchObject({ status: 429 });

    for (let i = 0; i < 4; i += 1) db.support_tickets.push({ ...db.support_tickets[0], id: `x${i}` });
    await expect(service.create('u1', { subject: 'Another', message: 'x' })).rejects.toMatchObject({ status: 429 });
  });
});
