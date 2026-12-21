import { Test, type TestingModule } from '@nestjs/testing';

import { SupabaseService } from '../supabase/supabase.service.js';
import { SupportService } from './support.service.js';
import type { CreateTicketDto } from './dto/create-ticket.dto.js';

type Result = { data: any; error: any };
type Options = {
  /** support_tickets select (getMine) / insert (create) result. */
  ticket?: Result;
  /** support_messages select (thread read) result. */
  thread?: Result;
  /** support_messages insert (appendMessage) result. */
  inserted?: Result;
  /** support_tickets update result (reopen / legacy fallback / bump). */
  updated?: Result;
};

/**
 * Minimal chainable Supabase mock: every builder method returns itself,
 * terminal methods resolve the configured result for the (table, operation).
 */
function supabaseMock(options: Options = {}) {
  const log: Array<{ table: string; mode: string; payload: any }> = [];

  const client = {
    from(table: string) {
      let mode: 'select' | 'insert' | 'update' = 'select';

      const result = (): Result => {
        if (table === 'support_messages') {
          return mode === 'insert'
            ? (options.inserted ?? { data: null, error: null })
            : (options.thread ?? { data: [], error: null });
        }
        // support_tickets
        if (mode === 'update') {
          return options.updated ?? { data: options.ticket?.data, error: null };
        }
        return options.ticket ?? { data: null, error: null };
      };

      const chain: any = {
        select: () => chain,
        insert: (row: any) => {
          mode = 'insert';
          log.push({ table, mode, payload: row });
          return chain;
        },
        update: (row: any) => {
          mode = 'update';
          log.push({ table, mode, payload: row });
          return chain;
        },
        eq: () => chain,
        order: () => chain,
        gt: () => chain,
        gte: () => chain,
        in: () => chain,
        limit: () => chain,
        single: async () => result(),
        maybeSingle: async () => result(),
        // Supabase builders are thenables — the mock mirrors that.
        // eslint-disable-next-line unicorn/no-thenable
        then: (onFulfilled: any, onRejected: any) =>
          Promise.resolve(result()).then(onFulfilled, onRejected),
      };
      return chain;
    },
  };

  return { supabase: { client } as unknown as SupabaseService, log };
}

async function buildService(options: Options = {}): Promise<{
  service: SupportService;
  log: Array<{ table: string; mode: string; payload: any }>;
}> {
  const { supabase, log } = supabaseMock(options);
  const module: TestingModule = await Test.createTestingModule({
    providers: [
      SupportService,
      { provide: SupabaseService, useValue: supabase },
    ],
  }).compile();

  return { service: module.get(SupportService), log };
}

const TICKET = {
  id: 'ticket-1',
  user_id: 'customer-1',
  subject: 'Top-up missing',
  message: 'My diamonds did not arrive',
  status: 'open',
  admin_reply: null,
  replied_at: null,
  created_at: '2026-12-19T10:00:00Z',
  updated_at: '2026-12-19T10:00:00Z',
};

const FIRST_MESSAGE = {
  id: 'msg-1',
  ticket_id: 'ticket-1',
  sender_id: 'customer-1',
  sender_role: 'customer',
  body: 'My diamonds did not arrive',
  created_at: '2026-12-19T10:00:00Z',
};

describe('SupportService chat thread', () => {
  it('appends the customer message to the thread', async () => {
    const { service, log } = await buildService({
      ticket: { data: TICKET, error: null },
      inserted: {
        data: { ...FIRST_MESSAGE, id: 'msg-2', body: 'Any update?' },
        error: null,
      },
      updated: { data: { status: 'open' }, error: null },
      thread: { data: [FIRST_MESSAGE], error: null },
    });

    const result = await service.sendMessage('customer-1', 'ticket-1', 'Any update?');

    expect(result.message.body).toBe('Any update?');
    expect(result.message.sender_role).toBe('customer');
    expect(result.reopened).toBe(false);

    const insert = log.find((l) => l.table === 'support_messages' && l.mode === 'insert');
    expect(insert?.payload).toMatchObject({
      ticket_id: 'ticket-1',
      sender_id: 'customer-1',
      sender_role: 'customer',
      body: 'Any update?',
    });
  });

  it('reopens a resolved ticket when the customer replies', async () => {
    const { service, log } = await buildService({
      ticket: { data: { ...TICKET, status: 'resolved' }, error: null },
      inserted: { data: { ...FIRST_MESSAGE, id: 'msg-3' }, error: null },
      updated: { data: { status: 'open' }, error: null },
      thread: { data: [], error: null },
    });

    const result = await service.sendMessage('customer-1', 'ticket-1', 'Still waiting');

    expect(result.reopened).toBe(true);
    expect(result.status).toBe('open');

    const update = log.find((l) => l.table === 'support_tickets' && l.mode === 'update');
    expect(update?.payload.status).toBe('open');
  });

  it('falls back to the legacy message column when the thread table is missing', async () => {
    const { service, log } = await buildService({
      ticket: { data: { ...TICKET, status: 'open' }, error: null },
      inserted: { data: null, error: { message: 'relation does not exist' } },
      updated: {
        data: { ...TICKET, message: 'My diamonds did not arrive\n\nStill nothing' },
        error: null,
      },
      thread: { data: null, error: { message: 'missing table' } },
    });

    const result = await service.sendMessage(
      'customer-1',
      'ticket-1',
      'Still nothing',
    );

    // The send button keeps working: the text lands on the ticket row.
    const update = log.find((l) => l.table === 'support_tickets' && l.mode === 'update');
    expect(update?.payload.message).toBe('My diamonds did not arrive\n\nStill nothing');
    expect(update?.payload.status).toBeUndefined();
    expect(result.message.body).toBe('Still nothing');
    expect(result.reopened).toBe(false);
  });

  it('reopens in the legacy fallback too', async () => {
    const { service, log } = await buildService({
      ticket: { data: { ...TICKET, status: 'closed' }, error: null },
      inserted: { data: null, error: { message: 'relation does not exist' } },
      updated: { data: { ...TICKET, status: 'open' }, error: null },
      thread: { data: null, error: { message: 'missing table' } },
    });

    const result = await service.sendMessage('customer-1', 'ticket-1', 'Hello?');

    const update = log.find((l) => l.table === 'support_tickets' && l.mode === 'update');
    expect(update?.payload.status).toBe('open');
    expect(result.reopened).toBe(true);
    expect(result.status).toBe('open');
  });

  it('reads the real thread when rows exist', async () => {
    const adminReply = {
      ...FIRST_MESSAGE,
      id: 'msg-2',
      sender_id: 'admin-1',
      sender_role: 'admin',
      body: 'Working on it',
      created_at: '2026-12-19T11:00:00Z',
    };
    const { service } = await buildService({
      ticket: { data: TICKET, error: null },
      thread: { data: [FIRST_MESSAGE, adminReply], error: null },
    });

    const result = await service.listMessages('customer-1', 'ticket-1');

    expect(result.data).toHaveLength(2);
    expect(result.data[1].sender_role).toBe('admin');
    expect(result.data[1].body).toBe('Working on it');
  });

  it('synthesizes a thread from the legacy columns for old tickets', async () => {
    const { service } = await buildService({
      ticket: {
        data: {
          ...TICKET,
          admin_reply: 'Sorry about that — credited now',
          replied_by: 'admin-1',
          replied_at: '2026-12-19T12:00:00Z',
        },
        error: null,
      },
      thread: { data: null, error: { message: 'missing table' } },
    });

    const result = await service.listMessages('customer-1', 'ticket-1');

    expect(result.data).toHaveLength(2);
    expect(result.data[0].sender_role).toBe('customer');
    expect(result.data[1].sender_role).toBe('admin');
    expect(result.data[1].body).toBe('Sorry about that — credited now');
    expect(result.data[1].created_at).toBe('2026-12-19T12:00:00Z');
  });

  it('refuses to read another customer’s thread', async () => {
    const { service } = await buildService({
      ticket: { data: null, error: null },
      thread: { data: [], error: null },
    });

    await expect(
      service.sendMessage('someone-else', 'ticket-1', 'hi'),
    ).rejects.toThrow('Support ticket not found');
  });

  it('records the first message of a new ticket in the thread', async () => {
    const { service, log } = await buildService({
      ticket: { data: { ...TICKET, id: 'ticket-9' }, error: null },
      inserted: { data: { ...FIRST_MESSAGE, ticket_id: 'ticket-9' }, error: null },
      thread: { data: [], error: null },
    });

    const dto: CreateTicketDto = {
      subject: 'Top-up missing',
      message: 'My diamonds did not arrive',
    };
    await service.create('customer-1', dto);

    const insert = log.find((l) => l.table === 'support_messages' && l.mode === 'insert');
    expect(insert?.payload).toMatchObject({
      ticket_id: 'ticket-9',
      sender_role: 'customer',
      body: 'My diamonds did not arrive',
    });
  });
});
