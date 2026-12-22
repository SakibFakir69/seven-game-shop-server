-- Customer reviews. A customer can review each delivered order once.
-- Nothing reaches the landing page until an admin turns on show_on_landing;
-- is_hidden keeps a review out of every public view. Only the API (service
-- role) reads or writes this table. Safe to run again.
create table if not exists public.reviews (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references public.users (id) on delete cascade,
  order_id uuid not null unique references public.orders (id) on delete cascade,
  game_id uuid references public.games (id) on delete set null,
  rating smallint not null check (rating between 1 and 5),
  comment text not null check (char_length(comment) between 3 and 500),
  show_on_landing boolean not null default false,
  is_hidden boolean not null default false,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists reviews_landing_idx
  on public.reviews (created_at desc)
  where show_on_landing and not is_hidden;
create index if not exists reviews_user_idx on public.reviews (user_id);
create index if not exists reviews_created_idx on public.reviews (created_at desc);

alter table public.reviews enable row level security;
revoke all on table public.reviews from anon, authenticated;
