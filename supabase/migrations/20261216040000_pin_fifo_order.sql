-- Make PIN allocation deterministic inside a batch.
--
-- All PINs of a batch are inserted in one statement, so their created_at is
-- identical. Ordering by id (random UUID) made FIFO allocation arbitrary.
-- Order by code inside the batch; created_at still guarantees older batches
-- are sold first.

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
      order by created_at asc, code asc, id asc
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
      order by created_at asc, code asc, id asc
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

revoke all on function public.claim_pin_for_order(uuid, uuid, text)
  from public, anon, authenticated;
grant execute on function public.claim_pin_for_order(uuid, uuid, text)
  to service_role;
