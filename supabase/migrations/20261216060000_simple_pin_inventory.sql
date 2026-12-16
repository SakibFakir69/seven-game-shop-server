-- Simplify PIN inventory to what the shop actually needs.
--
-- Admins buy a PIN with a face value ("amount", e.g. 400) and a purchase
-- price ("buy price", e.g. 780 BDT). Codes, suppliers and package binding are
-- no longer required: a PIN is just stock with a cost.
--
-- Delivery claims the oldest available PIN (FIFO), snapshots its real cost on
-- the order, and the profit report stays exactly the same.
--
-- Existing databases are preserved: the new columns are nullable and old rows
-- keep working. package_id becomes optional so new PINs can be generic stock.

-- ---------------------------------------------------------------------------
-- PIN batches: amount + buy price (unit_cost), package optional
-- ---------------------------------------------------------------------------
alter table public.pin_batches
  add column if not exists amount numeric(12, 2)
    check (amount is null or amount >= 0);

alter table public.pin_batches
  alter column package_id drop not null;

-- ---------------------------------------------------------------------------
-- Pins: amount + cost, package optional
-- ---------------------------------------------------------------------------
alter table public.pins
  add column if not exists amount numeric(12, 2)
    check (amount is null or amount >= 0);

alter table public.pins
  alter column package_id drop not null;

-- ---------------------------------------------------------------------------
-- Orders: remember the face value of the PIN that was sold
-- ---------------------------------------------------------------------------
alter table public.orders
  add column if not exists pin_amount numeric(12, 2);

-- ---------------------------------------------------------------------------
-- Atomic delivery + FIFO PIN allocation.
--
-- Selection order:
--   1. an explicit p_pin_id / p_pin_code, when supplied by the admin
--   2. otherwise the oldest available PIN for the order's package
--   3. otherwise the oldest generic PIN (package_id is null)
--
-- One transaction: lock the order, lock the PIN, mark it sold, decrement the
-- batch, deliver the order, snapshot the real PIN cost.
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
        and status = 'available'
        and (package_id = v_order.package_id or package_id is null)
      for update;

    if not found then
      raise exception using errcode = 'P0001', message = 'PIN_NOT_AVAILABLE';
    end if;
  elsif p_pin_code is not null and btrim(p_pin_code) <> '' then
    select * into v_pin
      from public.pins
      where status = 'available'
        and (package_id = v_order.package_id or package_id is null)
        and lower(code) = lower(btrim(p_pin_code))
      order by created_at asc, code asc, id asc
      limit 1
      for update;

    if not found then
      raise exception using errcode = 'P0001', message = 'PIN_NOT_AVAILABLE';
    end if;
  else
    select * into v_pin
      from public.pins
      where status = 'available'
        and (package_id = v_order.package_id or package_id is null)
      order by (package_id is null) asc, created_at asc, code asc, id asc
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
        pin_amount = v_pin.amount,
        cost_price = v_pin.cost,
        completed_at = now(),
        updated_at = now()
    where id = p_order_id;

  return jsonb_build_object(
    'pinId', v_pin.id,
    'pinCode', v_pin.code,
    'pinAmount', v_pin.amount,
    'cost', v_pin.cost,
    'batchId', v_pin.batch_id
  );
end;
$$;

revoke all on function public.claim_pin_for_order(uuid, uuid, text)
  from public, anon, authenticated;
grant execute on function public.claim_pin_for_order(uuid, uuid, text)
  to service_role;
