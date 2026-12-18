-- Per-user read receipts for customer-facing in-app notifications.
-- The admin console already manages `notifications`; customers only see
-- sent/in-app broadcasts aimed at `all` or `customers`. This table records
-- which of those a given user has already seen so the dashboard bell can show
-- a real unread count instead of a hard-coded badge.
--
-- Service-role only (RLS on, no policies): every read/write goes through the
-- NestJS API, which scopes rows to `req.user.id`.

create table if not exists public.notification_reads (
  user_id uuid not null references public.users (id) on delete cascade,
  notification_id uuid not null references public.notifications (id) on delete cascade,
  read_at timestamptz not null default now(),
  primary key (user_id, notification_id)
);

create index if not exists notification_reads_user_idx
  on public.notification_reads (user_id, notification_id);

alter table public.notification_reads enable row level security;
