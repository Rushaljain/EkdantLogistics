-- Ekdant Logistics: Persistent Multi-PC User Activity Audit Logs
-- Run this idempotent migration once in the Supabase SQL Editor after 001–004.

CREATE TABLE IF NOT EXISTS public.cfs_activity_logs (
  id TEXT PRIMARY KEY,
  username TEXT NOT NULL,
  category TEXT NOT NULL,
  action TEXT NOT NULL,
  payload JSONB NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_cfs_activity_logs_created_at ON public.cfs_activity_logs (created_at DESC);
CREATE INDEX IF NOT EXISTS idx_cfs_activity_logs_username ON public.cfs_activity_logs (username);
CREATE INDEX IF NOT EXISTS idx_cfs_activity_logs_category ON public.cfs_activity_logs (category);

ALTER TABLE public.cfs_activity_logs ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "Anon and auth full access activity logs" ON public.cfs_activity_logs;
CREATE POLICY "Anon and auth full access activity logs"
  ON public.cfs_activity_logs
  FOR ALL
  TO anon, authenticated
  USING (true)
  WITH CHECK (true);

ALTER TABLE public.cfs_activity_logs REPLICA IDENTITY DEFAULT;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_publication_tables
    WHERE pubname = 'supabase_realtime'
      AND schemaname = 'public'
      AND tablename = 'cfs_activity_logs'
  ) THEN
    EXECUTE 'ALTER PUBLICATION supabase_realtime ADD TABLE public.cfs_activity_logs';
  END IF;
END
$$;
