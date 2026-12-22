-- One messenger-style chat per customer, replacing support tickets.
-- Run after 20261221010000 and BEFORE deploying the matching API version.
--
-- The old support_tickets / support_messages tables are kept as they are, so
-- the previous API keeps working until the deploy. Run this file once more
-- after the deploy to copy anything written to a ticket in between.
-- Safe to run multiple times.

create table if not exists public.chat_messages (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references public.users (id) on delete cascade,
  sender_id uuid references public.users (id) on delete set null,
  sender_role text not null check (sender_role in ('customer', 'admin')),
  body text check (char_length(body) between 1 and 5000),
  image_path text,
  order_id uuid references public.orders (id) on delete set null,
  seen_at timestamptz,
  created_at timestamptz not null default now(),
  constraint chat_messages_not_empty check (body is not null or image_path is not null)
);

create index if not exists chat_messages_user_created_idx
  on public.chat_messages (user_id, created_at desc);
create index if not exists chat_messages_unseen_idx
  on public.chat_messages (user_id, sender_role) where seen_at is null;

-- API only: RLS on with no policies.
alter table public.chat_messages enable row level security;

-- The support inbox: one row per customer.
create or replace view public.support_chats with (security_invoker = true) as
select
  u.id as user_id,
  u.name,
  u.email,
  latest.body as last_message,
  latest.image_path is not null as last_message_has_image,
  latest.sender_role as last_sender_role,
  latest.created_at as last_message_at,
  coalesce(unseen.total, 0)::int as unread_count
from (
  select distinct on (user_id) user_id, body, image_path, sender_role, created_at
  from public.chat_messages
  order by user_id, created_at desc
) latest
join public.users u on u.id = latest.user_id
left join (
  select user_id, count(*) as total
  from public.chat_messages
  where sender_role = 'customer' and seen_at is null
  group by user_id
) unseen on unseen.user_id = latest.user_id;

revoke all on public.support_chats from anon, authenticated;
grant select on public.support_chats to service_role;

-- Photos are private; the API hands out links that expire after an hour.
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('chat-images', 'chat-images', false, 4194304,
        array['image/jpeg', 'image/png', 'image/webp', 'image/gif'])
on conflict (id) do nothing;

-- Copy the ticket history. Each ticket's subject goes on top of its first
-- message, and only the newest message of an unread ticket stays unread.
with history as (
  select m.id, m.ticket_id, m.sender_id, m.sender_role, m.body, m.created_at
  from public.support_messages m
  union all
  -- Tickets older than the message table keep their text on the ticket row.
  select t.id, t.id, t.user_id, 'customer', t.message, t.created_at
  from public.support_tickets t
  where not exists (
    select 1 from public.support_messages m
    where m.ticket_id = t.id and m.sender_role = 'customer'
  )
  union all
  select md5(t.id::text || ':reply')::uuid, t.id, t.replied_by, 'admin', t.admin_reply,
         coalesce(t.replied_at, t.updated_at)
  from public.support_tickets t
  where t.admin_reply <> '' and not exists (
    select 1 from public.support_messages m
    where m.ticket_id = t.id and m.sender_role = 'admin'
  )
), numbered as (
  select h.*,
    row_number() over (partition by ticket_id order by created_at, id) as position,
    row_number() over (partition by ticket_id, sender_role order by created_at desc, id desc) as newest
  from history h
)
insert into public.chat_messages
  (id, user_id, sender_id, sender_role, body, order_id, seen_at, created_at)
select
  n.id, t.user_id, n.sender_id, n.sender_role,
  left(case when n.position = 1 then t.subject || E'\n' || n.body else n.body end, 5000),
  case when n.position = 1 then t.order_id end,
  case
    when n.newest = 1 and n.sender_role = 'customer' and t.admin_unread then null
    when n.newest = 1 and n.sender_role = 'admin' and t.customer_unread then null
    else n.created_at
  end,
  n.created_at
from numbered n
join public.support_tickets t on t.id = n.ticket_id
on conflict (id) do nothing;
