-- Personal notifications and support chat unread state.
-- Apply BEFORE deploying the matching API version. Safe to run multiple times.

-- Personal notifications use audience 'user', which older API versions never
-- select, so they cannot show one customer's message to everyone.
alter table public.notifications
  add column if not exists user_id uuid references public.users (id) on delete cascade,
  add column if not exists order_id uuid references public.orders (id) on delete set null,
  add column if not exists ticket_id uuid references public.support_tickets (id) on delete set null;

alter table public.notifications drop constraint if exists notifications_audience_check;
alter table public.notifications add constraint notifications_audience_check
  check (audience in ('all', 'customers', 'admins', 'user'));

alter table public.notifications drop constraint if exists notifications_user_audience_check;
alter table public.notifications add constraint notifications_user_audience_check
  check ((audience = 'user') = (user_id is not null));

create index if not exists notifications_user_sent_idx
  on public.notifications (user_id, sent_at desc) where user_id is not null;
create index if not exists notifications_due_idx
  on public.notifications (scheduled_at) where status = 'scheduled';

do $$
begin
  if not exists (
    select 1 from information_schema.columns
    where table_schema = 'public' and table_name = 'support_tickets'
      and column_name = 'last_message_at'
  ) then
    alter table public.support_tickets
      add column last_message_at timestamptz not null default now(),
      add column customer_unread boolean not null default false,
      add column admin_unread boolean not null default true;

    -- Existing tickets: keep their order, and flag only those still waiting.
    update public.support_tickets t
      set last_message_at = coalesce(
            (select max(m.created_at) from public.support_messages m where m.ticket_id = t.id),
            t.replied_at, t.created_at),
          admin_unread = (t.status = 'open');
  end if;
end $$;

create index if not exists support_tickets_last_message_idx
  on public.support_tickets (last_message_at desc);
create index if not exists support_tickets_admin_unread_idx
  on public.support_tickets (last_message_at desc) where admin_unread;
create index if not exists support_tickets_customer_unread_idx
  on public.support_tickets (user_id) where customer_unread;
