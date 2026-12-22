-- Extra supplier regions sold for a game, besides Bangladesh and global.
-- For games the supplier sells without a Bangladesh or global listing
-- (an admin picks them in Pricing -> Supplier regions). Safe to run again.
alter table public.games
  add column if not exists extra_regions text[] not null default '{}';
