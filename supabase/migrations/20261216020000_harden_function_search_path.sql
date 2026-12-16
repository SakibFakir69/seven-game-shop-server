-- Harden the shared updated_at trigger function: a mutable search_path lets
-- callers influence name resolution inside a SECURITY DEFINER-adjacent path.
alter function public.set_updated_at() set search_path = pg_catalog, public;
