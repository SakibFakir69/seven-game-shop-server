-- Admin panel backend features: games, packages, payments, order audit, support.
-- Safe to run multiple times.

-- ---------------------------------------------------------------------------
-- Games metadata
-- ---------------------------------------------------------------------------
alter table public.games
  add column if not exists display_order integer not null default 0,
  add column if not exists requires_uid boolean not null default true,
  add column if not exists requires_server_id boolean not null default false;

create index if not exists games_active_display_order_idx
  on public.games (is_active, display_order, created_at);

-- ---------------------------------------------------------------------------
-- Packages
-- ---------------------------------------------------------------------------
create table if not exists public.packages (
  id uuid primary key default gen_random_uuid(),
  game_id uuid not null references public.games (id) on delete cascade,
  name text not null,
  description text,
  price numeric(12, 2) not null default 0 check (price >= 0),
  selling_price numeric(12, 2) not null check (selling_price >= 0),
  currency text not null default 'BDT',
  region text,
  package_identifier text,
  is_active boolean not null default true,
  display_order integer not null default 0,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create unique index if not exists packages_game_identifier_unique_idx
  on public.packages (game_id, package_identifier)
  where package_identifier is not null and package_identifier <> '';

create index if not exists packages_game_active_order_idx
  on public.packages (game_id, is_active, display_order, created_at);

-- ---------------------------------------------------------------------------
-- Orders: link to game/package + duplicate transaction protection
-- ---------------------------------------------------------------------------
alter table public.orders
  add column if not exists game_id uuid references public.games (id) on delete set null,
  add column if not exists package_id uuid references public.packages (id) on delete set null;

create unique index if not exists orders_order_number_unique_idx
  on public.orders (order_number)
  where order_number is not null and order_number <> '';

-- Payment/transaction IDs must be unique across all orders (case-insensitive).
create unique index if not exists orders_payment_id_unique_idx
  on public.orders (lower(payment_id))
  where payment_id is not null and payment_id <> '';

create index if not exists orders_status_created_idx
  on public.orders (status, created_at desc);
create index if not exists orders_user_created_idx
  on public.orders (user_id, created_at desc);
create index if not exists orders_player_id_idx
  on public.orders (player_id);
create index if not exists orders_payment_id_idx
  on public.orders (lower(payment_id));

-- ---------------------------------------------------------------------------
-- Order audit log
-- ---------------------------------------------------------------------------
create table if not exists public.order_audit_logs (
  id uuid primary key default gen_random_uuid(),
  order_id uuid not null references public.orders (id) on delete cascade,
  action text not null,
  actor_id uuid references public.users (id) on delete set null,
  actor_role text,
  from_status text,
  to_status text,
  metadata jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now()
);

create index if not exists order_audit_logs_order_created_idx
  on public.order_audit_logs (order_id, created_at);
create index if not exists order_audit_logs_actor_idx
  on public.order_audit_logs (actor_id, created_at desc);
create index if not exists order_audit_logs_action_idx
  on public.order_audit_logs (action, created_at desc);

-- ---------------------------------------------------------------------------
-- Payment receiving accounts (bKash / Nagad / Bank)
-- ---------------------------------------------------------------------------
create table if not exists public.payment_accounts (
  id uuid primary key default gen_random_uuid(),
  method text not null check (method in ('bkash', 'nagad', 'bank')),
  account_number text not null,
  account_name text,
  account_type text not null default 'personal',
  instructions text,
  is_active boolean not null default true,
  display_order integer not null default 0,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create unique index if not exists payment_accounts_method_number_unique_idx
  on public.payment_accounts (method, account_number);
create index if not exists payment_accounts_active_order_idx
  on public.payment_accounts (is_active, method, display_order);

-- ---------------------------------------------------------------------------
-- Customer support tickets
-- ---------------------------------------------------------------------------
create table if not exists public.support_tickets (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references public.users (id) on delete cascade,
  order_id uuid references public.orders (id) on delete set null,
  subject text not null,
  message text not null,
  status text not null default 'open'
    check (status in ('open', 'in_progress', 'resolved', 'closed')),
  admin_reply text,
  replied_by uuid references public.users (id) on delete set null,
  replied_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists support_tickets_user_created_idx
  on public.support_tickets (user_id, created_at desc);
create index if not exists support_tickets_status_created_idx
  on public.support_tickets (status, created_at desc);
