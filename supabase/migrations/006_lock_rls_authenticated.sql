-- Ekdant Logistics - Migration 006: Lock RLS & Storage strictly to Supabase `authenticated` users
-- IMPORTANT ROLLOUT ORDER:
--   1. Create the 5 internal staff users in Supabase Dashboard -> Authentication -> Users
--      (prashant@ekdant.internal, rushal@ekdant.internal, deepali@ekdant.internal,
--       sanskruti@ekdant.internal, vinod@ekdant.internal) with Auto-Confirm enabled.
--   2. Deploy the updated frontend bundle (using supabase.auth.signInWithPassword).
--   3. Run this migration in Supabase SQL Editor.

-- 1. Drop legacy plaintext accounts table (passwords now live hashed inside auth.users)
DROP TABLE IF EXISTS public.cfs_user_accounts CASCADE;

-- 2. Lock Warehouse Inventory Ledger (`public.cfs_inventory_ledger`)
ALTER TABLE IF EXISTS public.cfs_inventory_ledger ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "Allow anon access to cfs_inventory_ledger" ON public.cfs_inventory_ledger;
DROP POLICY IF EXISTS "Allow authenticated access to cfs_inventory_ledger" ON public.cfs_inventory_ledger;
CREATE POLICY "Allow authenticated access to cfs_inventory_ledger"
  ON public.cfs_inventory_ledger
  FOR ALL
  TO authenticated
  USING (true)
  WITH CHECK (true);

-- 3. Lock Warehouse Movement Logs (`public.cfs_movement_logs`)
ALTER TABLE IF EXISTS public.cfs_movement_logs ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "Allow anon access to cfs_movement_logs" ON public.cfs_movement_logs;
DROP POLICY IF EXISTS "Allow authenticated access to cfs_movement_logs" ON public.cfs_movement_logs;
CREATE POLICY "Allow authenticated access to cfs_movement_logs"
  ON public.cfs_movement_logs
  FOR ALL
  TO authenticated
  USING (true)
  WITH CHECK (true);

-- 4. Lock Document Vault Metadata (`public.cfs_document_vault`)
ALTER TABLE IF EXISTS public.cfs_document_vault ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "Allow anon access to cfs_document_vault" ON public.cfs_document_vault;
DROP POLICY IF EXISTS "Allow authenticated access to cfs_document_vault" ON public.cfs_document_vault;
CREATE POLICY "Allow authenticated access to cfs_document_vault"
  ON public.cfs_document_vault
  FOR ALL
  TO authenticated
  USING (true)
  WITH CHECK (true);

-- 5. Lock System Activity Logs (`public.cfs_activity_logs`)
ALTER TABLE IF EXISTS public.cfs_activity_logs ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "Anon and auth full access activity logs" ON public.cfs_activity_logs;
DROP POLICY IF EXISTS "Allow authenticated access to cfs_activity_logs" ON public.cfs_activity_logs;
CREATE POLICY "Allow authenticated access to cfs_activity_logs"
  ON public.cfs_activity_logs
  FOR ALL
  TO authenticated
  USING (true)
  WITH CHECK (true);

-- 6. Lock `ekdant-docs` Storage Bucket strictly to `authenticated` role
UPDATE storage.buckets
SET public = false
WHERE id = 'ekdant-docs';

DROP POLICY IF EXISTS "Allow anon select ekdant-docs" ON storage.objects;
DROP POLICY IF EXISTS "Allow anon insert ekdant-docs" ON storage.objects;
DROP POLICY IF EXISTS "Allow anon update ekdant-docs" ON storage.objects;
DROP POLICY IF EXISTS "Allow anon delete ekdant-docs" ON storage.objects;

DROP POLICY IF EXISTS "Allow authenticated select ekdant-docs" ON storage.objects;
DROP POLICY IF EXISTS "Allow authenticated insert ekdant-docs" ON storage.objects;
DROP POLICY IF EXISTS "Allow authenticated update ekdant-docs" ON storage.objects;
DROP POLICY IF EXISTS "Allow authenticated delete ekdant-docs" ON storage.objects;

CREATE POLICY "Allow authenticated select ekdant-docs"
  ON storage.objects
  FOR SELECT
  TO authenticated
  USING (bucket_id = 'ekdant-docs');

CREATE POLICY "Allow authenticated insert ekdant-docs"
  ON storage.objects
  FOR INSERT
  TO authenticated
  WITH CHECK (bucket_id = 'ekdant-docs');

CREATE POLICY "Allow authenticated update ekdant-docs"
  ON storage.objects
  FOR UPDATE
  TO authenticated
  USING (bucket_id = 'ekdant-docs')
  WITH CHECK (bucket_id = 'ekdant-docs');

CREATE POLICY "Allow authenticated delete ekdant-docs"
  ON storage.objects
  FOR DELETE
  TO authenticated
  USING (bucket_id = 'ekdant-docs');
