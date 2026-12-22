-- Security hardening. Run after 20261222000000. Safe to run multiple times.
--
-- The browser apps only use Supabase for sign-in; every table is read and
-- written by the API with the service-role key (which bypasses RLS). So the
-- public anon key and signed-in users get no direct table access at all.

-- ---------------------------------------------------------------------------
-- 1. RLS on every table in public, and no table privileges for anon /
--    authenticated. Without this a customer could, for example, PATCH their
--    own users row to role = 'super_admin' straight through the REST API.
-- ---------------------------------------------------------------------------
do $$
declare
  t record;
begin
  for t in
    select c.relname
    from pg_class c
    join pg_namespace n on n.oid = c.relnamespace
    where n.nspname = 'public' and c.relkind in ('r', 'p')
  loop
    execute format('alter table public.%I enable row level security', t.relname);
    execute format('revoke all on table public.%I from anon, authenticated', t.relname);
  end loop;
end $$;

-- Views and sequences too.
do $$
declare
  v record;
begin
  for v in
    select c.relname, c.relkind
    from pg_class c
    join pg_namespace n on n.oid = c.relnamespace
    where n.nspname = 'public' and c.relkind in ('v', 'm', 'S')
  loop
    if v.relkind = 'S' then
      execute format('revoke all on sequence public.%I from anon, authenticated', v.relname);
    else
      execute format('revoke all on public.%I from anon, authenticated', v.relname);
    end if;
  end loop;
end $$;

-- Tables created later start without grants for the public roles.
alter default privileges in schema public revoke all on tables from anon, authenticated;
alter default privileges in schema public revoke all on sequences from anon, authenticated;

-- ---------------------------------------------------------------------------
-- 2. A TrxID is unique only among orders that were not rejected. Otherwise
--    anyone who saw someone else's TrxID could submit it first on a cheap
--    order and block the real payer for good. Admins check the sender number
--    together with the TrxID before confirming.
-- ---------------------------------------------------------------------------
drop index if exists public.orders_payment_id_unique_idx;
create unique index orders_payment_id_unique_idx
  on public.orders (lower(payment_id))
  where payment_id is not null and payment_id <> '' and status <> 'rejected';

-- ---------------------------------------------------------------------------
-- 3. Log purge keeps supplier webhooks that were never applied to an order.
-- ---------------------------------------------------------------------------
create or replace function public.purge_old_logs(keep_days integer default 30)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  cutoff timestamptz := now() - make_interval(days => greatest(keep_days, 1));
begin
  delete from public.activity_logs where created_at < cutoff;
  delete from public.pricing_history where created_at < cutoff;
  delete from public.supplier_webhook_events
    where received_at < cutoff and processed_at is not null;
end;
$$;

revoke all on function public.purge_old_logs(integer) from public, anon, authenticated;
grant execute on function public.purge_old_logs(integer) to service_role;
