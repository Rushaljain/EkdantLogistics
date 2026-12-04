-- Ekdant Logistics: Multi-User Account Credentials & Activity Sync
-- Run this idempotent migration once in the Supabase SQL Editor after 001, 002, and 003.

CREATE TABLE IF NOT EXISTS public.cfs_user_accounts (
  id TEXT PRIMARY KEY,
  username TEXT NOT NULL,
  payload JSONB NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_cfs_user_accounts_username ON public.cfs_user_accounts (username);

ALTER TABLE public.cfs_user_accounts ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "Anon and auth full access accounts" ON public.cfs_user_accounts;
CREATE POLICY "Anon and auth full access accounts"
  ON public.cfs_user_accounts
  FOR ALL
  TO anon, authenticated
  USING (true)
  WITH CHECK (true);

ALTER TABLE public.cfs_user_accounts REPLICA IDENTITY DEFAULT;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_publication_tables
    WHERE pubname = 'supabase_realtime'
      AND schemaname = 'public'
      AND tablename = 'cfs_user_accounts'
  ) THEN
    EXECUTE 'ALTER PUBLICATION supabase_realtime ADD TABLE public.cfs_user_accounts';
  END IF;
END
$$;
