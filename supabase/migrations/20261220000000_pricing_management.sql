-- Pricing Management + RechargeGames supplier integration.
--
-- * suppliers          — external top-up suppliers (RechargeGames seeded here).
-- * games              — per-game supplier mapping, FX rate, margin, publish flag.
-- * packages           — supplier product identity/price, pricing mode, availability.
-- * orders             — exact pricing snapshot + supplier order tracking.
-- * pricing_history    — audit trail for every pricing/visibility change.
-- * supplier_webhook_events — idempotency log for supplier webhooks.
--
-- Existing manually-managed games/packages keep their storefront visibility;
-- supplier-discovered games/packages are created unpublished (`is_published=false`
-- and packages `is_active=false`) so nothing new goes live without an admin.
-- Safe to run multiple times.

-- ---------------------------------------------------------------------------
-- Suppliers
-- ---------------------------------------------------------------------------
create table if not exists public.suppliers (
  id uuid primary key default gen_random_uuid(),
  name text not null,
  slug text not null unique,
  api_base_url text,
  is_active boolean not null default true,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

insert into public.suppliers (name, slug, api_base_url)
values ('RechargeGames', 'rechargegames', 'https://api.rechargegame.games')
on conflict (slug) do update
  set name = excluded.name,
      api_base_url = excluded.api_base_url,
      updated_at = now();

alter table public.suppliers enable row level security;

-- ---------------------------------------------------------------------------
-- Games: supplier mapping + game-wise pricing configuration
-- ---------------------------------------------------------------------------
alter table public.games
  add column if not exists supplier_id uuid references public.suppliers (id) on delete set null,
  add column if not exists supplier_game_slug text,
  add column if not exists supplier_game_id text,
  add column if not exists exchange_rate numeric(12, 4),
  add column if not exists profit_margin numeric(6, 2),
  add column if not exists pricing_mode text not null default 'AUTO',
  add column if not exists is_published boolean not null default true,
  add column if not exists supplier_synced_at timestamptz;

-- Existing rows keep is_published=true from the ADD COLUMN default above.
-- New rows (including supplier sync imports) default to unpublished.
alter table public.games alter column is_published set default false;

do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'games_pricing_mode_check') then
    alter table public.games
      add constraint games_pricing_mode_check check (pricing_mode in ('AUTO', 'MANUAL'));
  end if;
  if not exists (select 1 from pg_constraint where conname = 'games_exchange_rate_check') then
    alter table public.games
      add constraint games_exchange_rate_check check (exchange_rate is null or exchange_rate > 0);
  end if;
  if not exists (select 1 from pg_constraint where conname = 'games_profit_margin_check') then
    alter table public.games
      add constraint games_profit_margin_check check (profit_margin is null or (profit_margin >= 0 and profit_margin <= 1000));
  end if;
end $$;

create index if not exists games_supplier_game_idx
  on public.games (supplier_id, supplier_game_slug);
create index if not exists games_storefront_idx
  on public.games (is_active, is_published, display_order);

-- ---------------------------------------------------------------------------
-- Packages: supplier product link, supplier pricing + pricing mode
-- ---------------------------------------------------------------------------
alter table public.packages
  add column if not exists supplier_id uuid references public.suppliers (id) on delete set null,
  add column if not exists supplier_product_id text,
  add column if not exists supplier_product_key text,
  add column if not exists supplier_price numeric(12, 4),
  add column if not exists supplier_currency text not null default 'USD',
  add column if not exists exchange_rate numeric(12, 4),
  add column if not exists profit_margin numeric(6, 2),
  add column if not exists pricing_mode text not null default 'AUTO',
  add column if not exists is_published boolean not null default true,
  add column if not exists supplier_available boolean not null default true,
  add column if not exists supplier_last_seen_at timestamptz,
  add column if not exists supplier_synced_at timestamptz;

alter table public.packages alter column is_published set default false;
alter table public.packages alter column selling_price set default 0;

-- Legacy packages without supplier costs are manually priced.
update public.packages
  set pricing_mode = 'MANUAL'
  where supplier_price is null
    and pricing_mode = 'AUTO'
    and supplier_product_key is null;

do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'packages_pricing_mode_check') then
    alter table public.packages
      add constraint packages_pricing_mode_check check (pricing_mode in ('AUTO', 'MANUAL'));
  end if;
  if not exists (select 1 from pg_constraint where conname = 'packages_supplier_price_check') then
    alter table public.packages
      add constraint packages_supplier_price_check check (supplier_price is null or supplier_price >= 0);
  end if;
  if not exists (select 1 from pg_constraint where conname = 'packages_exchange_rate_check') then
    alter table public.packages
      add constraint packages_exchange_rate_check check (exchange_rate is null or exchange_rate > 0);
  end if;
  if not exists (select 1 from pg_constraint where conname = 'packages_profit_margin_check') then
    alter table public.packages
      add constraint packages_profit_margin_check check (profit_margin is null or (profit_margin >= 0 and profit_margin <= 1000));
  end if;
  if not exists (select 1 from pg_constraint where conname = 'packages_selling_price_check') then
    alter table public.packages
      add constraint packages_selling_price_check check (selling_price >= 0);
  end if;
end $$;

-- A supplier product may only appear once in the catalog.
create unique index if not exists packages_supplier_product_key_unique_idx
  on public.packages (supplier_id, supplier_product_key)
  where supplier_product_key is not null and supplier_product_key <> '';
create unique index if not exists packages_supplier_product_id_unique_idx
  on public.packages (supplier_id, supplier_product_id)
  where supplier_product_id is not null and supplier_product_id <> '';

create index if not exists packages_supplier_sync_idx
  on public.packages (game_id, supplier_id, supplier_product_key);
create index if not exists packages_storefront_idx
  on public.packages (game_id, is_active, is_published, supplier_available, selling_price);
create index if not exists packages_supplier_available_idx
  on public.packages (supplier_id, supplier_available, supplier_last_seen_at);

-- ---------------------------------------------------------------------------
-- Orders: pricing snapshot + supplier fulfilment tracking
-- ---------------------------------------------------------------------------
alter table public.orders
  add column if not exists pricing_snapshot jsonb,
  add column if not exists supplier_id uuid references public.suppliers (id) on delete set null,
  add column if not exists supplier_order_id text,
  add column if not exists supplier_order_ids jsonb,
  add column if not exists supplier_status text,
  add column if not exists supplier_product_key text,
  add column if not exists supplier_submitted_at timestamptz,
  add column if not exists supplier_updated_at timestamptz,
  add column if not exists supplier_delivery_note text,
  add column if not exists supplier_failure_reason text;

create index if not exists orders_supplier_order_id_idx
  on public.orders (supplier_order_id);
create index if not exists orders_supplier_status_idx
  on public.orders (supplier_status, created_at desc);

-- ---------------------------------------------------------------------------
-- Pricing history / audit trail
-- ---------------------------------------------------------------------------
create table if not exists public.pricing_history (
  id uuid primary key default gen_random_uuid(),
  game_id uuid references public.games (id) on delete set null,
  package_id uuid references public.packages (id) on delete set null,
  supplier_id uuid references public.suppliers (id) on delete set null,
  action text not null,
  source text not null default 'admin' check (source in ('admin', 'supplier_sync', 'system')),
  actor_id uuid references public.users (id) on delete set null,
  old_values jsonb not null default '{}'::jsonb,
  new_values jsonb not null default '{}'::jsonb,
  metadata jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now()
);

create index if not exists pricing_history_game_created_idx
  on public.pricing_history (game_id, created_at desc);
create index if not exists pricing_history_package_created_idx
  on public.pricing_history (package_id, created_at desc);
create index if not exists pricing_history_action_created_idx
  on public.pricing_history (action, created_at desc);
create index if not exists pricing_history_created_idx
  on public.pricing_history (created_at desc);

alter table public.pricing_history enable row level security;

-- ---------------------------------------------------------------------------
-- Supplier webhook idempotency log
-- ---------------------------------------------------------------------------
create table if not exists public.supplier_webhook_events (
  id text primary key,
  supplier_id uuid references public.suppliers (id) on delete set null,
  event_type text,
  supplier_order_id text,
  order_id uuid references public.orders (id) on delete set null,
  payload jsonb not null default '{}'::jsonb,
  received_at timestamptz not null default now()
);

create index if not exists supplier_webhook_events_order_idx
  on public.supplier_webhook_events (order_id, received_at desc);

alter table public.supplier_webhook_events enable row level security;
