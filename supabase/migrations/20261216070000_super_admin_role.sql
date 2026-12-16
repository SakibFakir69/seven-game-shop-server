-- Allow the super_admin role used by the admin console.
-- The users table is managed by the storefront, where roles were limited to
-- customer / reseller / admin. The console needs a distinct super_admin role
-- for elevated actions (admin-user management, settings, restricted deletes).

ALTER TABLE public.users DROP CONSTRAINT IF EXISTS users_role_check;

ALTER TABLE public.users
  ADD CONSTRAINT users_role_check
  CHECK ((role)::text = ANY (ARRAY['customer'::text, 'reseller'::text, 'admin'::text, 'super_admin'::text]));
