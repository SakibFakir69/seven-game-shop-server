-- Subscriptions: packs the supplier activates on the customer's own account.
-- games.requires_account marks them; orders.account_login_enc holds the
-- customer's account email and password, encrypted by the server
-- (AES-256-GCM), and is erased once the order is delivered, rejected or
-- refunded. Safe to run again.
alter table public.games
  add column if not exists requires_account boolean not null default false;
alter table public.orders
  add column if not exists account_login_enc text;
comment on column public.orders.account_login_enc is
  'Encrypted customer account login for subscription orders. Erased after delivery, rejection or refund. Never sent to clients.';
