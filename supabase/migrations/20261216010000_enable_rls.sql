-- Lock down tables that are only accessed by the NestJS API through the
-- service-role key. Without RLS, the public anon key can read and write every
-- row (support tickets, audit logs, package prices, payment accounts).
--
-- These tables intentionally have no anon/authenticated policies. All public
-- catalog/payment reads go through the API (GET /games, /payment-accounts),
-- and every admin/customer operation is validated server-side.
--
-- The service_role used by the API bypasses RLS, so these statements do not
-- change API behaviour.

alter table public.order_audit_logs enable row level security;
alter table public.packages enable row level security;
alter table public.payment_accounts enable row level security;
alter table public.support_tickets enable row level security;
