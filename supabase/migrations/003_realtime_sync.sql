-- Ekdant Logistics: Enable Supabase Realtime for Concurrent Multi-PC Sync
-- Run this idempotent migration once in the Supabase SQL Editor after 001 and 002.

-- Ensure primary keys are emitted on DELETE events (DEFAULT emits PK columns)
ALTER TABLE public.cfs_inventory_ledger REPLICA IDENTITY DEFAULT;
ALTER TABLE public.cfs_movement_logs REPLICA IDENTITY DEFAULT;
ALTER TABLE public.cfs_document_vault REPLICA IDENTITY DEFAULT;

-- Idempotently attach all three sync tables to the supabase_realtime publication
DO $$
DECLARE
  tbl TEXT;
BEGIN
  FOREACH tbl IN ARRAY ARRAY[
    'cfs_inventory_ledger',
    'cfs_movement_logs',
    'cfs_document_vault'
  ]
  LOOP
    IF NOT EXISTS (
      SELECT 1
      FROM pg_publication_tables
      WHERE pubname = 'supabase_realtime'
        AND schemaname = 'public'
        AND tablename = tbl
    ) THEN
      EXECUTE format('ALTER PUBLICATION supabase_realtime ADD TABLE public.%I', tbl);
    END IF;
  END LOOP;
END
$$;
