-- PIN inventory is no longer part of the admin console.
--
-- Stock is tracked only as supplier purchases (public.purchases); orders are
-- delivered manually without claiming a PIN. Drop the pin stock tables and the
-- order/package columns that existed only for PIN allocation.

-- Orders: remove PIN allocation references and amounts.
alter table public.orders
  drop column if exists pin_id,
  drop column if exists pin_amount;

-- Packages: PIN delivery requirement no longer applies.
alter table public.packages
  drop column if exists requires_pin;

-- PIN stock tables (pins references pin_batches, so drop pins first).
drop table if exists public.pins cascade;
drop table if exists public.pin_batches cascade;

-- RPC used only for claiming a PIN during order delivery.
drop function if exists public.claim_pin_for_order(uuid, uuid, text) cascade;
