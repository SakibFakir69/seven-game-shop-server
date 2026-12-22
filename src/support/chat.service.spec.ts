import { createFakeSupabase, type Row } from '../testing/fake-supabase.js';
import { ChatService } from './chat.service.js';

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0]);
const image = (buffer: Buffer) => ({ buffer, mimetype: 'image/png' }) as Express.Multer.File;
const at = (minute: number) => new Date(Date.UTC(2026, 11, 1, 0, minute)).toISOString();

function build(messages: Row[] = [], options: { failOn?: (table: string, mode: string) => boolean } = {}) {
  const db: Record<string, Row[]> = {
    users: [{ id: 'u1', name: 'Rahim', email: 'r@test' }, { id: 'u2', name: 'Karim', email: 'k@test' }],
    orders: [{ id: 'o1', user_id: 'u1' }, { id: 'o2', user_id: 'u2' }],
    chat_messages: messages.map((message, index) => ({
      id: `m${index + 1}`, user_id: 'u1', sender_id: 'u1', sender_role: 'customer', body: `text ${index + 1}`,
      image_path: null, order_id: null, seen_at: null, created_at: at(index), ...message,
    })),
    support_chats: [],
  };
  const notifyUser = vi.fn(async (_userId: string, _input: any) => undefined);
  const supabase = createFakeSupabase(db, options);
  return { db, supabase, notifyUser, service: new ChatService(supabase, { notifyUser } as any) };
}
const bodies = (result: { data: Array<{ body: string | null }> }) => result.data.map((message) => message.body);

describe('ChatService', () => {
  it('lets a customer just write, without opening anything first', async () => {
    const { service } = build();
    await service.sendAsCustomer('u1', { body: 'Vai, diamond pai nai' });
    await service.sendAsAdmin('u1', 'admin-1', { body: 'Dekhchi' });
    expect(bodies(await service.customerMessages('u1'))).toEqual(['Vai, diamond pai nai', 'Dekhchi']);
  });

  it('never mixes two customers', async () => {
    const { service } = build([{}, { user_id: 'u2', sender_id: 'u2', body: 'secret' }]);
    expect(bodies(await service.customerMessages('u1'))).toEqual(['text 1']);
  });

  it('never shows admin account IDs or storage paths to the customer', async () => {
    const { service } = build([{ sender_role: 'admin', sender_id: 'admin-1', image_path: 'u1/a.png' }]);
    const visible = JSON.stringify((await service.customerMessages('u1')).data.map(({ image_url: _url, ...rest }) => rest));
    expect(visible).not.toContain('admin-1');
    expect(visible).not.toContain('a.png');
  });

  it('marks messages seen when the other side opens the chat', async () => {
    const { db, service } = build([{}, { sender_role: 'admin', sender_id: 'admin-1' }]);
    await service.customerMessages('u1');
    expect(db.chat_messages.map((m) => Boolean(m.seen_at))).toEqual([false, true]);

    expect((await service.customerMessages('u1')).seen_until).toBeNull();
    await service.adminMessages('u1');
    expect((await service.customerMessages('u1')).seen_until).toBe(at(0));
  });

  it('counts unread messages for the customer', async () => {
    const { service } = build([{ sender_role: 'admin' }, { sender_role: 'admin' }, {}]);
    expect(await service.unreadForCustomer('u1')).toBe(2);
    expect(await service.unreadForCustomer('u2')).toBe(0);
    await service.customerMessages('u1');
    expect(await service.unreadForCustomer('u1')).toBe(0);
  });

  it('opens on the newest messages and loads older ones on scroll', async () => {
    const { service } = build(Array.from({ length: 70 }, () => ({})));
    const latest = await service.customerMessages('u1');
    expect(latest.data).toHaveLength(30);
    expect(latest.data.at(-1)!.body).toBe('text 70');
    expect(latest.has_more).toBe(true);

    const older = await service.customerMessages('u1', { before: latest.data[0].id });
    expect(older.data.at(-1)!.body).toBe('text 40');
    const oldest = await service.customerMessages('u1', { before: older.data[0].id });
    expect(oldest.data).toHaveLength(10);
    expect(oldest.has_more).toBe(false);
  });

  it('does not mark new messages seen while scrolling old ones', async () => {
    const { db, service } = build([{ sender_role: 'admin' }, { sender_role: 'admin' }]);
    await service.customerMessages('u1', { before: 'm2' });
    expect(db.chat_messages[1].seen_at).toBeNull();
  });

  it('returns only new messages when polling', async () => {
    const { service } = build([{}, {}, {}]);
    expect(bodies(await service.customerMessages('u1', { after: 'm1' }))).toEqual(['text 2', 'text 3']);
    expect(bodies(await service.customerMessages('u1', { after: 'm3' }))).toEqual([]);
  });

  it("rejects another customer's message as a position", async () => {
    const { service } = build([{ user_id: 'u2' }]);
    await expect(service.customerMessages('u1', { after: 'm1' })).rejects.toMatchObject({ status: 400 });
  });

  it('sends a photo with a private, temporary link', async () => {
    const { db, supabase, service } = build();
    const sent = await service.sendAsCustomer('u1', {}, image(PNG));
    expect(sent.body).toBeNull();
    expect(sent.image_url).toMatch(/^https:\/\/signed\.test\/u1\/.+\.png$/);
    expect(db.chat_messages[0].image_path).toMatch(/^u1\/.+\.png$/);
    expect([...supabase.files.values()][0].options).toMatchObject({ contentType: 'image/png' });
  });

  it('refuses a fake image and an empty message', async () => {
    const { supabase, service } = build();
    await expect(service.sendAsCustomer('u1', {}, image(Buffer.from('<script>')))).rejects.toMatchObject({ status: 400 });
    await expect(service.sendAsCustomer('u1', {})).rejects.toMatchObject({ status: 400 });
    expect(supabase.files.size).toBe(0);
  });

  it('reports a failed send and does not leave the photo behind', async () => {
    const { supabase, service } = build([], { failOn: (table, mode) => table === 'chat_messages' && mode === 'insert' });
    await expect(service.sendAsAdmin('u1', 'admin-1', { body: 'Hi' }, image(PNG))).rejects.toMatchObject({ status: 500 });
    expect(supabase.files.size).toBe(0);
  });

  it("attaches only the customer's own order", async () => {
    const { db, service } = build();
    await service.sendAsCustomer('u1', { body: 'Eta', orderId: 'o1' });
    expect(db.chat_messages[0].order_id).toBe('o1');
    await expect(service.sendAsCustomer('u1', { body: 'x', orderId: 'o2' })).rejects.toMatchObject({ status: 400 });
    await expect(service.sendAsAdmin('u1', 'admin-1', { body: 'x', orderId: 'o2' })).rejects.toMatchObject({ status: 400 });
  });

  it('notifies the customer once until they open the chat', async () => {
    const { notifyUser, service } = build();
    await service.sendAsAdmin('u1', 'admin-1', { body: 'One' });
    await service.sendAsAdmin('u1', 'admin-1', { body: 'Two' });
    expect(notifyUser).toHaveBeenCalledTimes(1);
    expect(notifyUser.mock.calls[0][0]).toBe('u1');
    await service.customerMessages('u1');
    await service.sendAsAdmin('u1', 'admin-1', { body: 'Three' });
    expect(notifyUser).toHaveBeenCalledTimes(2);
  });

  it('limits customer spam but not support', async () => {
    const { service } = build();
    for (let i = 0; i < 20; i += 1) await service.sendAsCustomer('u1', { body: `m${i}` });
    await expect(service.sendAsCustomer('u1', { body: 'too many' })).rejects.toMatchObject({ status: 429 });
    await expect(service.sendAsAdmin('u1', 'admin-1', { body: 'ok' })).resolves.toBeTruthy();
  });

  it('gives support an inbox, newest chat first, searchable', async () => {
    const { db, service } = build();
    db.support_chats.push(
      { user_id: 'u1', name: 'Rahim', email: 'r@test', last_message: 'old', last_message_at: at(1), unread_count: 0 },
      { user_id: 'u2', name: 'করিম', email: 'k@test', last_message: 'new', last_message_at: at(2), unread_count: 3 },
    );
    expect((await service.listChats()).data.map((chat: any) => chat.user_id)).toEqual(['u2', 'u1']);
    expect((await service.listChats({ search: 'করিম' })).data).toHaveLength(1);
    expect((await service.listChats({ unread: true })).data).toHaveLength(1);
    expect(await service.unreadForAdmin()).toBe(1);
  });

  it('returns 404 for a customer that does not exist', async () => {
    const { service } = build();
    await expect(service.adminMessages('nope')).rejects.toMatchObject({ status: 404 });
    await expect(service.sendAsAdmin('nope', 'admin-1', { body: 'x' })).rejects.toMatchObject({ status: 404 });
  });
});

describe('ChatService when the database is not set up', () => {
  it('answers 503 and names the migration in the log when the chat table is missing', async () => {
    const client = {
      from: () => {
        const chain: any = {
          select: () => chain,
          eq: () => chain,
          gte: () => chain,
          is: () => chain,
          order: () => chain,
          limit: () => chain,
          then: (resolve: any) =>
            resolve({
              data: null,
              count: null,
              error: { code: 'PGRST205', message: "Could not find the table 'public.chat_messages' in the schema cache" },
            }),
        };
        return chain;
      },
    };
    const service = new ChatService({ client } as any);
    const logged = vi.spyOn((service as any).logger, 'error').mockImplementation(() => undefined);

    await expect(service.customerMessages('u1')).rejects.toMatchObject({ status: 503 });
    expect(String(logged.mock.calls[0][0])).toContain('20261221020000_messenger_chat.sql');
  });

  it('keeps the generic 500 for other database errors', async () => {
    const { service } = build([], { failOn: (table) => table === 'chat_messages' });
    await expect(service.customerMessages('u1')).rejects.toMatchObject({ status: 500 });
  });
});
