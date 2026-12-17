-- Low stock threshold only existed for the removed PIN inventory.
alter table public.admin_settings
  drop column if exists low_stock_threshold;
