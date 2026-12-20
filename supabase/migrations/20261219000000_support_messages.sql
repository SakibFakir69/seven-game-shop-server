-- Two-way chat thread for support tickets.
--
-- The original design stored one `message` (customer) and one `admin_reply`
-- on the ticket row, so a customer could never continue the conversation —
-- after the first exchange there was nothing to reply to. This table turns
-- every ticket into a real message thread; `support_tickets.message` and
-- `admin_reply` stay in place for backward compatibility (they still hold
-- the first customer message and the latest admin reply).
--
-- Service-role only (RLS on, no policies): every read/write goes through the
-- NestJS API, which scopes rows to the ticket owner / admin role.
-- Safe to run multiple times.

create table if not exists public.support_messages (
  id uuid primary key default gen_random_uuid(),
  ticket_id uuid not null references public.support_tickets (id) on delete cascade,
  sender_id uuid references public.users (id) on delete set null,
  sender_role text not null default 'customer'
    check (sender_role in ('customer', 'admin')),
  body text not null check (char_length(body) between 1 and 5000),
  created_at timestamptz not null default now()
);

-- Thread reads are always "one ticket, oldest -> newest".
create index if not exists support_messages_ticket_created_idx
  on public.support_messages (ticket_id, created_at, id);

alter table public.support_messages enable row level security;
