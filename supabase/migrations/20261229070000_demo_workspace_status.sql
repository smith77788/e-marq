-- A demo workspace is a tenant with its own status. Every cron fan-out selects
-- tenants with status IN ('active','pending'), so a separate status keeps demo
-- workspaces out of all of them, and out of the public storefront.
-- In its own file: a new enum value can't be used in the transaction that adds it.
ALTER TYPE public.tenant_status ADD VALUE IF NOT EXISTS 'demo';
