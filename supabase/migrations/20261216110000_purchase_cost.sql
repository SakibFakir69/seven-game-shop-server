-- Purchases now track two values:
--   amount = how much was bought from the supplier
--   cost   = how much that amount cost (money spent)
-- Existing rows stored money spent in `amount`, so copy it into `cost`.

alter table public.purchases
  add column if not exists cost numeric(12, 2);

update public.purchases
set cost = amount
where cost is null;

alter table public.purchases
  alter column cost set not null;

alter table public.purchases
  drop constraint if exists purchases_cost_check;

alter table public.purchases
  add constraint purchases_cost_check check (cost > 0);
