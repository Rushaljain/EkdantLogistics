-- =========================================================================
-- Ekdant Logistics - Multi-PC 8-Document Vault Cloud Sync Schema
-- Migration: 002_document_vault.sql
-- =========================================================================

-- 1. Metadata Index Table (lightweight JSONB; binaries live Gzip-compressed in Storage bucket)
CREATE TABLE IF NOT EXISTS public.cfs_document_vault (
    id TEXT PRIMARY KEY,
    blob_id TEXT,
    slot TEXT NOT NULL,
    scope TEXT NOT NULL,
    invoice_no TEXT,
    container_no TEXT,
    storage_path TEXT,
    payload JSONB NOT NULL,
    updated_at TIMESTAMPTZ DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_cfs_document_vault_invoice ON public.cfs_document_vault (invoice_no);
CREATE INDEX IF NOT EXISTS idx_cfs_document_vault_container ON public.cfs_document_vault (container_no);
CREATE INDEX IF NOT EXISTS idx_cfs_document_vault_blob ON public.cfs_document_vault (blob_id);
CREATE INDEX IF NOT EXISTS idx_cfs_document_vault_updated ON public.cfs_document_vault (updated_at DESC);

ALTER TABLE public.cfs_document_vault ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "Allow anon access to cfs_document_vault" ON public.cfs_document_vault;
CREATE POLICY "Allow anon access to cfs_document_vault"
    ON public.cfs_document_vault
    FOR ALL
    TO anon, authenticated
    USING (true)
    WITH CHECK (true);

-- 2. Private Gzip Binary Storage Bucket (`ekdant-docs`)
INSERT INTO storage.buckets (id, name, public)
VALUES ('ekdant-docs', 'ekdant-docs', false)
ON CONFLICT (id) DO NOTHING;

DROP POLICY IF EXISTS "Allow anon select ekdant-docs" ON storage.objects;
CREATE POLICY "Allow anon select ekdant-docs"
    ON storage.objects FOR SELECT
    TO anon, authenticated
    USING (bucket_id = 'ekdant-docs');

DROP POLICY IF EXISTS "Allow anon insert ekdant-docs" ON storage.objects;
CREATE POLICY "Allow anon insert ekdant-docs"
    ON storage.objects FOR INSERT
    TO anon, authenticated
    WITH CHECK (bucket_id = 'ekdant-docs');

DROP POLICY IF EXISTS "Allow anon update ekdant-docs" ON storage.objects;
CREATE POLICY "Allow anon update ekdant-docs"
    ON storage.objects FOR UPDATE
    TO anon, authenticated
    USING (bucket_id = 'ekdant-docs')
    WITH CHECK (bucket_id = 'ekdant-docs');

DROP POLICY IF EXISTS "Allow anon delete ekdant-docs" ON storage.objects;
CREATE POLICY "Allow anon delete ekdant-docs"
    ON storage.objects FOR DELETE
    TO anon, authenticated
    USING (bucket_id = 'ekdant-docs');
