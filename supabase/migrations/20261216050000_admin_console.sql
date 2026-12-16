-- Admin console features: coupons, notifications, settings, finance,
-- activity logs and additional banner / purchase metadata.
--
-- All tables are accessed only through the NestJS API using the service-role
-- key. RLS is enabled without policies so anon/authenticated cannot read or
-- write these tables directly.

-- ---------------------------------------------------------------------------
-- Banners: richer metadata + ordering + reactivation
-- ---------------------------------------------------------------------------
alter table public.banners
  add column if not exists title text,
  add column if not exists subtitle text,
  add column if not exists link_url text,
  add column if not exists display_order integer not null default 0,
  add column if not exists updated_at timestamptz not null default now();

drop trigger if exists trg_banners_updated_at on public.banners;
create trigger trg_banners_updated_at
  before update on public.banners
  for each row execute function public.set_updated_at();

-- ---------------------------------------------------------------------------
-- PIN purchases: supplier payment tracking (drives supplier balance)
-- ---------------------------------------------------------------------------
alter table public.pin_batches
  add column if not exists amount_paid numeric(12, 2) not null default 0,
  add column if not exists reference text;

update public.pin_batches
  set amount_paid = 0
  where amount_paid is null;

-- ---------------------------------------------------------------------------
-- Coupons
-- ---------------------------------------------------------------------------
create table if not exists public.coupons (
  id uuid primary key default gen_random_uuid(),
  code text not null check (length(btrim(code)) >= 2),
  description text,
  type text not null default 'percentage'
    check (type in ('percentage', 'fixed')),
  value numeric(12, 2) not null check (value > 0),
  min_order numeric(12, 2) not null default 0 check (min_order >= 0),
  max_discount numeric(12, 2) check (max_discount is null or max_discount > 0),
  usage_limit integer not null default 0 check (usage_limit >= 0),
  used_count integer not null default 0 check (used_count >= 0),
  status text not null default 'active'
    check (status in ('active', 'disabled')),
  expires_at timestamptz,
  created_by uuid references public.users (id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create unique index if not exists coupons_code_unique_idx
  on public.coupons (lower(code));
create index if not exists coupons_status_created_idx
  on public.coupons (status, created_at desc);

drop trigger if exists trg_coupons_updated_at on public.coupons;
create trigger trg_coupons_updated_at
  before update on public.coupons
  for each row execute function public.set_updated_at();

-- ---------------------------------------------------------------------------
-- Notifications (admin broadcasts / announcements)
-- ---------------------------------------------------------------------------
create table if not exists public.notifications (
  id uuid primary key default gen_random_uuid(),
  title text not null check (length(btrim(title)) > 0),
  message text not null check (length(btrim(message)) > 0),
  type text not null default 'info'
    check (type in ('info', 'promo', 'alert', 'maintenance')),
  audience text not null default 'all'
    check (audience in ('all', 'customers', 'admins')),
  channel text not null default 'in_app'
    check (channel in ('in_app', 'email', 'push')),
  status text not null default 'draft'
    check (status in ('draft', 'scheduled', 'sent', 'archived')),
  action_url text,
  scheduled_at timestamptz,
  sent_at timestamptz,
  created_by uuid references public.users (id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists notifications_status_created_idx
  on public.notifications (status, created_at desc);

drop trigger if exists trg_notifications_updated_at on public.notifications;
create trigger trg_notifications_updated_at
  before update on public.notifications
  for each row execute function public.set_updated_at();

-- ---------------------------------------------------------------------------
-- Admin settings (singleton row id = 1)
-- ---------------------------------------------------------------------------
create table if not exists public.admin_settings (
  id integer primary key default 1 check (id = 1),
  site_name text not null default 'Seven Game Shop',
  support_email text,
  support_phone text,
  currency text not null default 'BDT',
  timezone text not null default 'Asia/Dhaka',
  order_prefix text not null default 'SGS',
  low_stock_threshold integer not null default 5 check (low_stock_threshold >= 0),
  maintenance_mode boolean not null default false,
  maintenance_message text,
  email_notifications boolean not null default true,
  push_notifications boolean not null default true,
  announcement text,
  updated_by uuid references public.users (id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

insert into public.admin_settings (id)
values (1)
on conflict (id) do nothing;

drop trigger if exists trg_admin_settings_updated_at on public.admin_settings;
create trigger trg_admin_settings_updated_at
  before update on public.admin_settings
  for each row execute function public.set_updated_at();

-- ---------------------------------------------------------------------------
-- Activity logs (admin mutation audit trail)
-- ---------------------------------------------------------------------------
create table if not exists public.activity_logs (
  id uuid primary key default gen_random_uuid(),
  actor_id uuid references public.users (id) on delete set null,
  actor_name text,
  actor_email text,
  actor_role text,
  action text not null,
  entity_type text,
  entity_id text,
  description text,
  metadata jsonb not null default '{}'::jsonb,
  ip text,
  created_at timestamptz not null default now()
);

create index if not exists activity_logs_created_idx
  on public.activity_logs (created_at desc);
create index if not exists activity_logs_actor_idx
  on public.activity_logs (actor_id, created_at desc);
create index if not exists activity_logs_entity_idx
  on public.activity_logs (entity_type, created_at desc);

-- ---------------------------------------------------------------------------
-- Expenses
-- ---------------------------------------------------------------------------
create table if not exists public.expenses (
  id uuid primary key default gen_random_uuid(),
  title text not null check (length(btrim(title)) > 0),
  category text not null default 'Other',
  amount numeric(12, 2) not null check (amount > 0),
  payment_method text,
  vendor text,
  reference text,
  expense_date date not null default current_date,
  notes text,
  created_by uuid references public.users (id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists expenses_date_idx
  on public.expenses (expense_date desc);
create index if not exists expenses_category_idx
  on public.expenses (category);

drop trigger if exists trg_expenses_updated_at on public.expenses;
create trigger trg_expenses_updated_at
  before update on public.expenses
  for each row execute function public.set_updated_at();

-- ---------------------------------------------------------------------------
-- Investments
-- ---------------------------------------------------------------------------
create table if not exists public.investments (
  id uuid primary key default gen_random_uuid(),
  investor_name text not null check (length(btrim(investor_name)) > 0),
  amount numeric(12, 2) not null check (amount > 0),
  investment_type text not null default 'capital'
    check (investment_type in ('capital', 'equity', 'loan', 'other')),
  status text not null default 'active'
    check (status in ('active', 'returned', 'withdrawn')),
  expected_return numeric(12, 2) check (expected_return is null or expected_return >= 0),
  invested_at date not null default current_date,
  notes text,
  created_by uuid references public.users (id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists investments_date_idx
  on public.investments (invested_at desc);
create index if not exists investments_status_idx
  on public.investments (status);

drop trigger if exists trg_investments_updated_at on public.investments;
create trigger trg_investments_updated_at
  before update on public.investments
  for each row execute function public.set_updated_at();

-- ---------------------------------------------------------------------------
-- Lock down new tables (service role bypasses RLS).
-- ---------------------------------------------------------------------------
alter table public.coupons enable row level security;
alter table public.notifications enable row level security;
alter table public.admin_settings enable row level security;
alter table public.activity_logs enable row level security;
alter table public.expenses enable row level security;
alter table public.investments enable row level security;
