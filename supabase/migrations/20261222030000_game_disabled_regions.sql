-- Regions an admin switched off for a game (Bangladesh, global or unlabelled
-- regions are on by default). Pairs with games.extra_regions, the other
-- countries' regions switched on. Safe to run again.
alter table public.games
  add column if not exists extra_regions text[] not null default '{}';
alter table public.games
  add column if not exists disabled_regions text[] not null default '{}';
