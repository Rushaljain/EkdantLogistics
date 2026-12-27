-- Aqua Total Logistics — Migration 007: Postgres Tables for Saved Container Plans & Dispatched Containers
-- Replaces JSON-blob last-write-wins Storage sync with row-level upserts + Realtime multi-PC auto-sync.
-- Run this idempotent migration once in Supabase Dashboard -> SQL Editor (after Migrations 001–006).

-- 1. Saved Container Plans
CREATE TABLE IF NOT EXISTS public.cfs_saved_container_plans (
  id TEXT PRIMARY KEY,
  title TEXT,
  customer TEXT,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  payload JSONB NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_cfs_saved_container_plans_updated_at
  ON public.cfs_saved_container_plans (updated_at DESC);

ALTER TABLE public.cfs_saved_container_plans ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "Allow authenticated access to cfs_saved_container_plans" ON public.cfs_saved_container_plans;
CREATE POLICY "Allow authenticated access to cfs_saved_container_plans"
  ON public.cfs_saved_container_plans
  FOR ALL
  TO authenticated
  USING (true)
  WITH CHECK (true);

ALTER TABLE public.cfs_saved_container_plans REPLICA IDENTITY FULL;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_publication_tables
    WHERE pubname = 'supabase_realtime'
      AND schemaname = 'public'
      AND tablename = 'cfs_saved_container_plans'
  ) THEN
    EXECUTE 'ALTER PUBLICATION supabase_realtime ADD TABLE public.cfs_saved_container_plans';
  END IF;
END
$$;

-- 2. Dispatched Containers Registry (keeps full shipmentSnapshot safely in Postgres)
CREATE TABLE IF NOT EXISTS public.cfs_dispatched_containers (
  id TEXT PRIMARY KEY,
  container_number TEXT,
  consignee_name TEXT,
  stuffing_date TEXT,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  payload JSONB NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_cfs_dispatched_containers_updated_at
  ON public.cfs_dispatched_containers (updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_cfs_dispatched_containers_container_no
  ON public.cfs_dispatched_containers (container_number);

ALTER TABLE public.cfs_dispatched_containers ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "Allow authenticated access to cfs_dispatched_containers" ON public.cfs_dispatched_containers;
CREATE POLICY "Allow authenticated access to cfs_dispatched_containers"
  ON public.cfs_dispatched_containers
  FOR ALL
  TO authenticated
  USING (true)
  WITH CHECK (true);

ALTER TABLE public.cfs_dispatched_containers REPLICA IDENTITY FULL;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_publication_tables
    WHERE pubname = 'supabase_realtime'
      AND schemaname = 'public'
      AND tablename = 'cfs_dispatched_containers'
  ) THEN
    EXECUTE 'ALTER PUBLICATION supabase_realtime ADD TABLE public.cfs_dispatched_containers';
  END IF;
END
$$;
