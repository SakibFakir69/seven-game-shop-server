-- PIN inventory + profit tracking.
--
-- Business flow:
--   1. Admin buys PINs from a supplier -> creates a PIN batch (unit cost + codes).
--   2. Customer buys a package -> order snapshots the package cost as an estimate.
--   3. Admin delivers the order -> one available PIN is atomically claimed,
--      and the order stores the PIN code + the real PIN cost.
--   4. Profit report = delivered order amount - cost of the PIN actually sold.
--
-- The server talks to these tables through the service-role key only, so RLS is
-- enabled without policies (anon/authenticated are blocked, service_role
-- bypasses RLS).

-- ---------------------------------------------------------------------------
-- Packages: does delivery require a PIN from inventory?
-- ---------------------------------------------------------------------------
alter table public.packages
  add column if not exists requires_pin boolean not null default false;

-- ---------------------------------------------------------------------------
-- PIN batches (one purchase from a supplier)
-- ---------------------------------------------------------------------------
create table if not exists public.pin_batches (
  id uuid primary key default gen_random_uuid(),
  package_id uuid not null references public.packages (id) on delete restrict,
  game_id uuid references public.games (id) on delete set null,
  supplier text,
  unit_cost numeric(12, 2) not null check (unit_cost >= 0),
  quantity integer not null check (quantity > 0),
  quantity_remaining integer not null check (
    quantity_remaining >= 0 and quantity_remaining <= quantity
  ),
  note text,
  purchased_at timestamptz not null default now(),
  created_by uuid references public.users (id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists pin_batches_package_created_idx
  on public.pin_batches (package_id, created_at desc);

-- ---------------------------------------------------------------------------
-- Individual PIN codes
-- ---------------------------------------------------------------------------
create table if not exists public.pins (
  id uuid primary key default gen_random_uuid(),
  batch_id uuid not null references public.pin_batches (id) on delete cascade,
  package_id uuid not null references public.packages (id) on delete restrict,
  code text not null check (length(btrim(code)) > 0),
  cost numeric(12, 2) not null check (cost >= 0),
  status text not null default 'available'
    check (status in ('available', 'sold', 'void')),
  order_id uuid references public.orders (id) on delete set null,
  sold_at timestamptz,
  created_at timestamptz not null default now()
);

-- A code cannot be reused for the same package (case-insensitive).
create unique index if not exists pins_package_code_unique_idx
  on public.pins (package_id, lower(code));

create index if not exists pins_package_status_created_idx
  on public.pins (package_id, status, created_at, id);
create index if not exists pins_batch_idx
  on public.pins (batch_id, created_at);
create index if not exists pins_order_idx
  on public.pins (order_id);

-- ---------------------------------------------------------------------------
-- Orders: PIN + cost/profit snapshot
-- ---------------------------------------------------------------------------
alter table public.orders
  add column if not exists pin_id uuid references public.pins (id) on delete set null,
  add column if not exists pin_code text,
  add column if not exists cost_price numeric(12, 2);

create index if not exists orders_pin_id_idx on public.orders (pin_id);

-- ---------------------------------------------------------------------------
-- updated_at trigger for pin batches (matches existing tables)
-- ---------------------------------------------------------------------------
drop trigger if exists trg_pin_batches_updated_at on public.pin_batches;
create trigger trg_pin_batches_updated_at
  before update on public.pin_batches
  for each row execute function public.set_updated_at();

-- ---------------------------------------------------------------------------
-- Atomic delivery + PIN allocation.
--
-- One transaction:
--   * locks the order and verifies it is confirmed
--   * picks the requested PIN (by id / code) or the oldest available PIN
--   * marks it sold, decrements the batch, and marks the order delivered
--   * snapshots the real PIN cost on the order
--
-- Raises:
--   ORDER_NOT_FOUND | ORDER_NOT_CONFIRMED | ORDER_HAS_NO_PACKAGE
--   PIN_NOT_AVAILABLE | NO_PIN_AVAILABLE
-- ---------------------------------------------------------------------------
create or replace function public.claim_pin_for_order(
  p_order_id uuid,
  p_pin_id uuid default null,
  p_pin_code text default null
)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
  v_order public.orders%rowtype;
  v_pin public.pins%rowtype;
begin
  select * into v_order
    from public.orders
    where id = p_order_id
    for update;

  if not found then
    raise exception using errcode = 'P0002', message = 'ORDER_NOT_FOUND';
  end if;

  if v_order.status <> 'confirmed' then
    raise exception using errcode = 'P0001', message = 'ORDER_NOT_CONFIRMED';
  end if;

  if v_order.package_id is null then
    raise exception using errcode = 'P0001', message = 'ORDER_HAS_NO_PACKAGE';
  end if;

  if p_pin_id is not null then
    select * into v_pin
      from public.pins
      where id = p_pin_id
        and package_id = v_order.package_id
        and status = 'available'
      for update;

    if not found then
      raise exception using errcode = 'P0001', message = 'PIN_NOT_AVAILABLE';
    end if;
  elsif p_pin_code is not null and btrim(p_pin_code) <> '' then
    select * into v_pin
      from public.pins
      where package_id = v_order.package_id
        and status = 'available'
        and lower(code) = lower(btrim(p_pin_code))
      order by created_at asc, id asc
      limit 1
      for update;

    if not found then
      raise exception using errcode = 'P0001', message = 'PIN_NOT_AVAILABLE';
    end if;
  else
    select * into v_pin
      from public.pins
      where package_id = v_order.package_id
        and status = 'available'
      order by created_at asc, id asc
      limit 1
      for update;

    if not found then
      raise exception using errcode = 'P0001', message = 'NO_PIN_AVAILABLE';
    end if;
  end if;

  update public.pins
    set status = 'sold',
        order_id = p_order_id,
        sold_at = now()
    where id = v_pin.id;

  update public.pin_batches
    set quantity_remaining = greatest(quantity_remaining - 1, 0),
        updated_at = now()
    where id = v_pin.batch_id;

  update public.orders
    set status = 'delivered',
        pin_id = v_pin.id,
        pin_code = v_pin.code,
        cost_price = v_pin.cost,
        completed_at = now(),
        updated_at = now()
    where id = p_order_id;

  return jsonb_build_object(
    'pinId', v_pin.id,
    'pinCode', v_pin.code,
    'cost', v_pin.cost,
    'batchId', v_pin.batch_id
  );
end;
$$;

-- Functions are executable by PUBLIC by default. Only the API's service role
-- may trigger a delivery/PIN claim.
revoke all on function public.claim_pin_for_order(uuid, uuid, text)
  from public, anon, authenticated;
grant execute on function public.claim_pin_for_order(uuid, uuid, text)
  to service_role;

-- ---------------------------------------------------------------------------
-- RLS: service role only (the API validates every caller itself)
-- ---------------------------------------------------------------------------
alter table public.pin_batches enable row level security;
alter table public.pins enable row level security;
