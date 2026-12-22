-- One USDT -> BDT rate for the RechargeGames supplier instead of one per game,
-- games that are switched off are also unpublished, and logs are kept for 30 days.
-- Safe to run multiple times.

-- ---------------------------------------------------------------------------
-- Global supplier rate
-- ---------------------------------------------------------------------------
alter table public.suppliers
  add column if not exists usdt_rate numeric(12, 4),
  add column if not exists usdt_rate_updated_at timestamptz;

do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'suppliers_usdt_rate_check') then
    alter table public.suppliers
      add constraint suppliers_usdt_rate_check check (usdt_rate is null or (usdt_rate > 0 and usdt_rate <= 1000));
  end if;
end $$;

-- Start from the rate most games already used, so prices do not jump.
update public.suppliers s
set usdt_rate = picked.rate,
    usdt_rate_updated_at = now()
from (
  select supplier_id, exchange_rate as rate
  from public.games
  where exchange_rate is not null and exchange_rate > 0 and exchange_rate <= 1000
    and supplier_id is not null
  group by supplier_id, exchange_rate
  order by count(*) desc, exchange_rate desc
  limit 1
) picked
where s.id = picked.supplier_id
  and s.usdt_rate is null;

-- ---------------------------------------------------------------------------
-- Active means visible: imported games were active but unpublished.
-- ---------------------------------------------------------------------------
update public.games
set is_active = false, updated_at = now()
where is_published = false and is_active = true;

update public.games
set is_published = false, updated_at = now()
where is_active = false and is_published = true;

-- ---------------------------------------------------------------------------
-- 30-day log retention
-- ---------------------------------------------------------------------------
create index if not exists supplier_webhook_events_received_idx
  on public.supplier_webhook_events (received_at);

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
  delete from public.supplier_webhook_events where received_at < cutoff;
end;
$$;

revoke all on function public.purge_old_logs(integer) from public, anon, authenticated;
grant execute on function public.purge_old_logs(integer) to service_role;

-- Run it every night when pg_cron is available. The API also purges once a
-- day, so this is only a backup.
do $$
begin
  if exists (select 1 from pg_available_extensions where name = 'pg_cron') then
    create extension if not exists pg_cron;
    if exists (select 1 from cron.job where jobname = 'purge-old-logs') then
      perform cron.unschedule('purge-old-logs');
    end if;
    perform cron.schedule('purge-old-logs', '15 21 * * *', 'select public.purge_old_logs(30)');
  end if;
exception when others then
  raise notice 'pg_cron not scheduled: %', sqlerrm;
end $$;
