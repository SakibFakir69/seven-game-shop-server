-- Order reliability: recoverable webhooks, partial supplier orders, refunds
-- and supplier retries. Apply BEFORE deploying the matching API version.
-- Safe to run multiple times.

-- An event is only a duplicate once it has actually been applied.
do $$
begin
  if not exists (
    select 1 from information_schema.columns
    where table_schema = 'public'
      and table_name = 'supplier_webhook_events'
      and column_name = 'processed_at'
  ) then
    alter table public.supplier_webhook_events add column processed_at timestamptz;
    -- Events matched to an order before this migration count as processed.
    update public.supplier_webhook_events
      set processed_at = received_at
      where order_id is not null;
  end if;
end $$;

create index if not exists supplier_webhook_events_unprocessed_idx
  on public.supplier_webhook_events (supplier_order_id)
  where processed_at is null;

-- supplier_failed_parts: parts the supplier refused to create.
-- supplier_attempt: bumped on retry so the supplier sees a new buyer_ref.
-- refund_status stays 'none' for existing failed orders: whether those were
-- already refunded by hand is unknown.
alter table public.orders
  add column if not exists supplier_failed_parts integer not null default 0,
  add column if not exists supplier_attempt integer not null default 1,
  add column if not exists refund_status text not null default 'none',
  add column if not exists refund_amount numeric(12, 2),
  add column if not exists refund_reference text,
  add column if not exists refunded_at timestamptz,
  add column if not exists refunded_by uuid references public.users (id) on delete set null;

do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'orders_refund_status_check') then
    alter table public.orders
      add constraint orders_refund_status_check
      check (refund_status in ('none', 'pending', 'refunded'));
  end if;
end $$;

create index if not exists orders_refund_pending_idx
  on public.orders (created_at desc)
  where refund_status = 'pending';
