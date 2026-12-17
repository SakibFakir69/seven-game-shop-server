-- Simplified supplier purchases: a plain spending history.
--
-- Admins record what they bought and from whom (e.g. Shell, UniPin) with a
-- single amount. Packages, quantity, unit cost, purchase total, amount paid
-- and outstanding balances are gone, and purchases no longer create PIN stock.

-- ---------------------------------------------------------------------------
-- Purchases (supplier spending history)
-- ---------------------------------------------------------------------------
create table if not exists public.purchases (
  id uuid primary key default gen_random_uuid(),
  supplier text not null check (length(btrim(supplier)) > 0),
  amount numeric(12, 2) not null check (amount > 0),
  reference text,
  note text,
  purchased_at timestamptz not null default now(),
  created_by uuid references public.users (id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists purchases_purchased_at_idx
  on public.purchases (purchased_at desc);
create index if not exists purchases_supplier_idx
  on public.purchases (lower(supplier));

drop trigger if exists trg_purchases_updated_at on public.purchases;
create trigger trg_purchases_updated_at
  before update on public.purchases
  for each row execute function public.set_updated_at();

-- Service-role only, like the rest of the admin tables.
alter table public.purchases enable row level security;

-- Carry over anything already logged as a PIN batch so history is not lost.
-- Only runs while the new table is still empty.
insert into public.purchases (supplier, amount, reference, note, purchased_at, created_by)
select
  btrim(b.supplier),
  round(coalesce(b.amount, b.quantity * b.unit_cost), 2),
  b.reference,
  b.note,
  b.purchased_at,
  b.created_by
from public.pin_batches b
where b.supplier is not null
  and btrim(b.supplier) <> ''
  and coalesce(b.amount, b.quantity * b.unit_cost) > 0
  and not exists (select 1 from public.purchases);

-- ---------------------------------------------------------------------------
-- Retire the old purchase-only columns on PIN batches.
--
-- pin_batches stays as the PIN stock ledger used by order delivery, but it no
-- longer tracks supplier payments.
-- ---------------------------------------------------------------------------
alter table public.pin_batches
  drop column if exists amount_paid;
