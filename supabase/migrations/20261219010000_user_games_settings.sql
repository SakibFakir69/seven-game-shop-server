-- Customer "My Games" shelf + persisted account settings.
--
-- * user_games  — games the customer explicitly added ("I play this").
--                 Order history is merged in read-only at the API layer, so
--                 this table only stores what the customer chose to save.
-- * user_settings — per-user JSON preferences (notification categories, …).
--                 Kept in one row per user so new preferences never need a
--                 migration.
--
-- Service-role only (RLS on, no policies): every read/write goes through the
-- NestJS API, which scopes rows to `req.user.id`.
-- Safe to run multiple times.

create table if not exists public.user_games (
  user_id uuid not null references public.users (id) on delete cascade,
  game_id uuid not null references public.games (id) on delete cascade,
  created_at timestamptz not null default now(),
  primary key (user_id, game_id)
);

create index if not exists user_games_game_idx
  on public.user_games (game_id);

alter table public.user_games enable row level security;

create table if not exists public.user_settings (
  user_id uuid primary key references public.users (id) on delete cascade,
  preferences jsonb not null default '{}'::jsonb,
  updated_at timestamptz not null default now()
);

alter table public.user_settings enable row level security;
