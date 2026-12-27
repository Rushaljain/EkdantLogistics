// Ekdant Logistics - Hybrid Compressed 8-Document Vault (IndexedDB + Gzip + Supabase Multi-PC Sync)
// Metadata syncs via Postgres (`cfs_document_vault`); deduplicated Gzip binaries upload once to
// Supabase Storage (`ekdant-docs`) and lazy-download into local IndexedDB cache on demand.

import * as XLSX from 'xlsx';
import type {
  CFSLedgerEntry,
  VaultDocScope,
  VaultDocSlot,
  VaultDocumentRecord
} from '../types/index.ts';
import { isSupabaseConfigured, supabase } from './supabaseClient.ts';
import { getCurrentOperatorName, recordUserActivity } from './authStore.ts';
import { logAppActivity } from './activityLogger.ts';
import { getDispatchedContainers } from './dispatchedContainersStore.ts';
import { parseShippingBillPairs } from './containerPlanHelpers.ts';
import { safeWriteLocalStorageWithRetention } from './retentionPolicy.ts';

export const VAULT_INDEX_STORAGE_KEY = 'ekdant_document_vault_index_v1';
const VAULT_DB_NAME = 'ekdant_document_vault_db_v1';
const VAULT_DB_VERSION = 1;
const VAULT_STORE_NAME = 'blobs';
const VAULT_TABLE = 'cfs_document_vault';
const VAULT_BUCKET = 'ekdant-docs';

export type VaultCloudStatus = 'local' | 'syncing' | 'synced' | 'setup_needed' | 'error';

let currentVaultCloudStatus: VaultCloudStatus = isSupabaseConfigured() ? 'synced' : 'local';
let currentVaultCloudMessage = '';

export function getVaultCloudStatus(): { status: VaultCloudStatus; message: string } {
  return { status: currentVaultCloudStatus, message: currentVaultCloudMessage };
}

function setVaultCloudStatus(status: VaultCloudStatus, message = ''): void {
  if (status === currentVaultCloudStatus && message === currentVaultCloudMessage) return;
  currentVaultCloudStatus = status;
  currentVaultCloudMessage = message;
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent('ekdant-vault-updated'));
  }
}

function isMissingCloudSchemaError(err: any): boolean {
  const msg = String(err?.message || err || '').toLowerCase();
  return (
    err?.code === 'PGRST205' ||
    err?.code === '42P01' ||
    msg.includes('does not exist') ||
    msg.includes('bucket not found') ||
    msg.includes('could not find the table') ||
    msg.includes('not found')
  );
}

export interface VaultSlotDefinition {
  slot: VaultDocSlot;
  label: string;
  shortLabel: string;
  scope: VaultDocScope;
  accept: string;
  description: string;
}

export const VAULT_DOC_SLOTS: VaultSlotDefinition[] = [
  {
    slot: 'CARTING_INVOICE',
    label: 'Carting Invoice',
    shortLabel: 'Carting Inv',
    scope: 'INVOICE',
    accept: '.pdf,.xlsx,.xls,.doc,.docx,.csv,.jpg,.jpeg,.png',
    description: 'Initial factory carting-in invoice'
  },
  {
    slot: 'FINAL_INVOICE',
    label: 'Final Invoice',
    shortLabel: 'Final Inv',
    scope: 'INVOICE',
    accept: '.pdf,.xlsx,.xls,.doc,.docx,.csv,.jpg,.jpeg,.png',
    description: 'Final verified export invoice required before dispatch'
  },
  {
    slot: 'PACKING_LIST',
    label: 'Packing List',
    shortLabel: 'Packing List',
    scope: 'INVOICE',
    accept: '.pdf,.xlsx,.xls,.doc,.docx,.csv,.jpg,.jpeg,.png',
    description: 'Pallet-by-pallet packing list & weights'
  },
  {
    slot: 'TAX_INVOICE',
    label: 'Tax / Commercial Invoice',
    shortLabel: 'Tax Inv',
    scope: 'INVOICE',
    accept: '.pdf,.xlsx,.xls,.doc,.docx,.jpg,.jpeg,.png',
    description: 'Final tax / commercial invoice copy'
  },
  {
    slot: 'SHIPPING_BILL',
    label: 'Shipping Bill (SB)',
    shortLabel: 'Shipping Bill',
    scope: 'INVOICE',
    accept: '.pdf,.xlsx,.xls,.doc,.docx,.jpg,.jpeg,.png',
    description: 'Customs Shipping Bill / Let Export Order'
  },
  {
    slot: 'DG_DECLARATION',
    label: 'DG Declaration',
    shortLabel: 'DG Form',
    scope: 'CONTAINER',
    accept: '.pdf,.html,.htm,.doc,.docx,.xlsx,.xls',
    description: 'IMO / IMDG Dangerous Goods Declaration (shared per container)'
  },
  {
    slot: 'BILL_OF_LADING',
    label: 'Bill of Lading (BL)',
    shortLabel: 'BL Draft / Copy',
    scope: 'CONTAINER',
    accept: '.pdf,.html,.htm,.doc,.docx,.xlsx,.xls',
    description: 'Carrier Bill of Lading instructions / copy (shared per container)'
  },
  {
    slot: 'CLP',
    label: 'Container Load Plan (CLP) / Loading Sheet',
    shortLabel: 'CLP / Loading',
    scope: 'CONTAINER',
    accept: '.pdf,.xlsx,.xls,.doc,.docx,.html,.htm,.csv,.jpg,.jpeg,.png',
    description: 'User-uploaded Container Load Plan & stuffing loading sheet (1 per container)'
  },
  {
    slot: 'VGM',
    label: 'Verified Gross Mass (VGM)',
    shortLabel: 'VGM',
    scope: 'CONTAINER',
    accept: '.pdf,.xlsx,.xls,.doc,.docx,.html,.htm,.jpg,.jpeg,.png',
    description: 'SOLAS Verified Gross Mass certificate (shared per container)'
  }
];

function cleanCode(val?: string): string {
  return String(val || '')
    .trim()
    .replace(/^#/, '')
    .replace(/[^A-Z0-9]/gi, '')
    .toUpperCase();
}

export function getInvoiceContainerNumbers(entry: CFSLedgerEntry): string[] {
  const set = new Set<string>();
  const addIfPresent = (c?: string) => {
    const k = cleanCode(c);
    if (k) set.add(k);
  };
  addIfPresent(entry.containerNo);
  (entry.pallets || []).forEach((p) => addIfPresent(p.containerNo));
  return Array.from(set);
}

// =========================================================================
// METADATA INDEX (localStorage)
// =========================================================================

export function getVaultIndex(): VaultDocumentRecord[] {
  if (typeof window === 'undefined') return [];
  try {
    const raw = window.localStorage.getItem(VAULT_INDEX_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch (err) {
    console.warn('[DocumentVault] Failed to read index:', err);
    return [];
  }
}

function saveVaultIndex(records: VaultDocumentRecord[]): void {
  if (typeof window === 'undefined') return;
  try {
    safeWriteLocalStorageWithRetention(VAULT_INDEX_STORAGE_KEY, records, {
      isActive: () => false,
      getDate: (r) => r.updatedAt || r.createdAt
    });
    window.dispatchEvent(new CustomEvent('ekdant-vault-updated'));
  } catch (err) {
    console.error('[DocumentVault] Failed to save index:', err);
  }
}

// =========================================================================
// INDEXEDDB BLOB STORAGE
// =========================================================================

interface VaultBlobPayload {
  id: string;
  data: ArrayBuffer;
  compressionType: 'gzip' | 'none';
  mimeType: string;
  fileName: string;
}

function openVaultDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    if (typeof window === 'undefined' || !window.indexedDB) {
      reject(new Error('IndexedDB is unavailable in this browser context.'));
      return;
    }
    const req = window.indexedDB.open(VAULT_DB_NAME, VAULT_DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(VAULT_STORE_NAME)) {
        db.createObjectStore(VAULT_STORE_NAME, { keyPath: 'id' });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error || new Error('Failed to open Document Vault DB'));
  });
}

async function putVaultBlob(payload: VaultBlobPayload): Promise<void> {
  const db = await openVaultDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(VAULT_STORE_NAME, 'readwrite');
    tx.objectStore(VAULT_STORE_NAME).put(payload);
    tx.oncomplete = () => {
      db.close();
      resolve();
    };
    tx.onerror = () => {
      db.close();
      reject(tx.error || new Error('Failed to store document blob'));
    };
  });
}

async function getVaultBlob(id: string): Promise<VaultBlobPayload | null> {
  const db = await openVaultDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(VAULT_STORE_NAME, 'readonly');
    const req = tx.objectStore(VAULT_STORE_NAME).get(id);
    req.onsuccess = () => {
      db.close();
      resolve((req.result as VaultBlobPayload) || null);
    };
    req.onerror = () => {
      db.close();
      reject(req.error || new Error('Failed to read document blob'));
    };
  });
}

async function deleteVaultBlob(id: string): Promise<void> {
  if (typeof window === 'undefined' || !window.indexedDB) return;
  try {
    const db = await openVaultDb();
    await new Promise<void>((resolve) => {
      const tx = db.transaction(VAULT_STORE_NAME, 'readwrite');
      tx.objectStore(VAULT_STORE_NAME).delete(id);
      tx.oncomplete = () => {
        db.close();
        resolve();
      };
      tx.onerror = () => {
        db.close();
        resolve();
      };
    });
  } catch {
    // ignore cleanup error
  }
}

// =========================================================================
// LOSSLESS GZIP COMPRESSION / DECOMPRESSION
// =========================================================================

async function compressArrayBuffer(
  rawBuffer: ArrayBuffer
): Promise<{ data: ArrayBuffer; compressionType: 'gzip' | 'none' }> {
  if (typeof CompressionStream === 'undefined' || rawBuffer.byteLength < 512) {
    return { data: rawBuffer, compressionType: 'none' };
  }
  try {
    const stream = new Blob([rawBuffer]).stream().pipeThrough(new CompressionStream('gzip'));
    const compressedBuf = await new Response(stream).arrayBuffer();
    if (compressedBuf.byteLength > 0 && compressedBuf.byteLength < rawBuffer.byteLength) {
      return { data: compressedBuf, compressionType: 'gzip' };
    }
    return { data: rawBuffer, compressionType: 'none' };
  } catch {
    return { data: rawBuffer, compressionType: 'none' };
  }
}

async function decompressArrayBuffer(
  storedBuffer: ArrayBuffer,
  compressionType: 'gzip' | 'none'
): Promise<ArrayBuffer> {
  if (compressionType !== 'gzip' || typeof DecompressionStream === 'undefined') {
    return storedBuffer;
  }
  const stream = new Blob([storedBuffer]).stream().pipeThrough(new DecompressionStream('gzip'));
  return await new Response(stream).arrayBuffer();
}

export function inferMimeTypeFromFileName(fileName: string, fallback = 'application/octet-stream'): string {
  const lower = fileName.toLowerCase();
  if (lower.endsWith('.pdf')) return 'application/pdf';
  if (lower.endsWith('.html') || lower.endsWith('.htm')) return 'text/html';
  if (lower.endsWith('.docx')) {
    return 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
  }
  if (lower.endsWith('.doc')) return 'application/msword';
  if (lower.endsWith('.xlsx')) {
    return 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
  }
  if (lower.endsWith('.xls')) return 'application/vnd.ms-excel';
  if (lower.endsWith('.csv')) return 'text/csv';
  if (lower.endsWith('.png')) return 'image/png';
  if (lower.endsWith('.jpg') || lower.endsWith('.jpeg')) return 'image/jpeg';
  if (lower.endsWith('.txt')) return 'text/plain';
  return fallback;
}

// =========================================================================
// PUBLIC SAVE / QUERY / RESOLVE APIS
// =========================================================================

export interface SaveVaultDocParams {
  slot: VaultDocSlot;
  invoiceNo: string;
  linkedInvoiceNos?: string[];
  containerNo?: string;
  customer?: string;
  fileOrBlob: Blob;
  fileName: string;
  mimeType?: string;
  source?: 'UPLOADED' | 'GENERATED';
  suppressActivityLog?: boolean;
  replaceExisting?: boolean;
}

async function computeContentBlobId(buffer: ArrayBuffer, fallbackId: string): Promise<string> {
  try {
    if (typeof crypto !== 'undefined' && crypto.subtle?.digest) {
      const digest = await crypto.subtle.digest('SHA-256', buffer);
      const hex = Array.from(new Uint8Array(digest))
        .map((b) => b.toString(16).padStart(2, '0'))
        .join('');
      return `blob_${hex}`;
    }
  } catch {
    // Fallback when subtle crypto unavailable (non-secure context)
  }
  return fallbackId;
}

// Serialize vault index + IndexedDB mutations so parallel saves (e.g., DG + BL on dispatch or multi-invoice batches) never overwrite each other.
let vaultMutationTail: Promise<void> = Promise.resolve();

function enqueueVaultMutation<T>(fn: () => Promise<T>): Promise<T> {
  const next = vaultMutationTail.then(fn, fn);
  vaultMutationTail = next.then(
    () => undefined,
    () => undefined
  );
  return next;
}

export async function saveDocumentToVault(params: SaveVaultDocParams): Promise<VaultDocumentRecord> {
  const slotDef = VAULT_DOC_SLOTS.find((s) => s.slot === params.slot);
  const scope: VaultDocScope = slotDef?.scope || 'INVOICE';
  const cleanPrimaryInv = cleanCode(params.invoiceNo);
  const linkedSet = new Set<string>();
  if (cleanPrimaryInv) linkedSet.add(cleanPrimaryInv);
  (params.linkedInvoiceNos || []).forEach((n) => {
    const k = cleanCode(n);
    if (k) linkedSet.add(k);
  });
  const linkedInvoiceNos = Array.from(linkedSet);
  const cleanContainer = cleanCode(params.containerNo);

  const rawBuffer = await params.fileOrBlob.arrayBuffer();
  const originalSize = rawBuffer.byteLength;
  const { data: compressedBuffer, compressionType } = await compressArrayBuffer(rawBuffer);
  const compressedSize = compressedBuffer.byteLength;

  const mimeType =
    (params.mimeType && params.mimeType.trim()) ||
    params.fileOrBlob.type ||
    inferMimeTypeFromFileName(params.fileName);

  const nowIso = new Date().toISOString();
  const id = `vdoc_${params.slot.toLowerCase()}_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
  const blobId = await computeContentBlobId(rawBuffer, id);
  const storagePath = `blobs/${blobId}.bin`;

  const record: VaultDocumentRecord = await enqueueVaultMutation(async () => {
    const existing = getVaultIndex();
    const blobAlreadyStored =
      existing.some((r) => (r.blobId || r.id) === blobId) &&
      Boolean(await getVaultBlob(blobId).catch(() => null));

    if (!blobAlreadyStored) {
      await putVaultBlob({
        id: blobId,
        data: compressedBuffer,
        compressionType,
        mimeType,
        fileName: params.fileName
      });
    }

    const latestExisting = getVaultIndex();
    const candidateDeleteRecords: VaultDocumentRecord[] = [];

    const filtered = latestExisting.filter((rec) => {
      if (params.replaceExisting === false) return true;
      if (rec.slot !== params.slot) return true;
      if (scope === 'INVOICE') {
        const recKey = cleanCode(rec.invoiceNo);
        const recCont = cleanCode(rec.containerNo);
        const sameInvoice = Boolean(cleanPrimaryInv && recKey === cleanPrimaryInv);
        const sameBlContainer =
          params.slot === 'BILL_OF_LADING' && Boolean(cleanContainer && recCont && recCont === cleanContainer);
        if (sameInvoice || sameBlContainer) {
          candidateDeleteRecords.push(rec);
          return false;
        }
        return true;
      }
      // CONTAINER scope: replace if same container OR exact same invoice target
      const recContainer = cleanCode(rec.containerNo);
      const sameContainer = Boolean(cleanContainer && recContainer && recContainer === cleanContainer);
      const sameSingleInvoice =
        !cleanContainer &&
        !recContainer &&
        Boolean(cleanPrimaryInv && cleanCode(rec.invoiceNo) === cleanPrimaryInv);
      if (sameContainer || sameSingleInvoice) {
        candidateDeleteRecords.push(rec);
        return false;
      }
      return true;
    });

    const newRecord: VaultDocumentRecord = {
      id,
      blobId,
      slot: params.slot,
      scope,
      invoiceNo: params.invoiceNo.trim(),
      linkedInvoiceNos,
      containerNo: params.containerNo?.trim() || undefined,
      customer: params.customer?.trim() || undefined,
      fileName: params.fileName,
      mimeType,
      originalSize,
      compressedSize,
      compressionType,
      source: params.source || 'UPLOADED',
      uploadedBy: getCurrentOperatorName(),
      storagePath,
      createdAt: nowIso,
      updatedAt: nowIso
    };

    const nextIndex = [newRecord, ...filtered];
    const activeBlobKeys = new Set(nextIndex.map((r) => r.blobId || r.id));

    // Reference-counted local & cloud cleanup for replaced slot entries
    candidateDeleteRecords.forEach((oldRec) => {
      const oldKey = oldRec.blobId || oldRec.id;
      if (!activeBlobKeys.has(oldKey)) {
        void deleteVaultBlob(oldKey);
      }
      void deleteVaultRecordFromCloud(oldRec, nextIndex);
    });

    saveVaultIndex(nextIndex);
    inFlightUpsertVaultIds.add(newRecord.id);
    return newRecord;
  });

  // Fire-and-forget cloud sync so UI responds immediately while multi-PC sync completes in background
  void syncVaultRecordToCloud(record, compressedBuffer);
  if (!params.suppressActivityLog) {
    recordUserActivity('Vault Doc Saved', `${record.invoiceNo || record.containerNo || 'Doc'} • ${record.fileName}`);
    logAppActivity({
      category: 'VAULT',
      action: record.source === 'GENERATED' ? 'Vault Document Generated' : 'Vault Document Uploaded',
      summary: `${record.source === 'GENERATED' ? 'Archived generated' : 'Uploaded'} ${record.slot} document "${record.fileName}"`,
      invoiceNo: record.invoiceNo,
      containerNo: record.containerNo,
      customer: record.customer,
      details: {
        slot: record.slot,
        scope: record.scope,
        fileName: record.fileName,
        originalSize: record.originalSize,
        compressedSize: record.compressedSize
      }
    });
  }
  return record;
}

const inFlightUpsertVaultIds = new Set<string>();
const inFlightDeleteVaultIds = new Set<string>();
let activeVaultHydrationPromise: Promise<VaultDocumentRecord[]> | null = null;

function markVaultRecordCloudSyncedQuietly(id: string, expectedUpdatedAt: string, syncedRecord: VaultDocumentRecord): void {
  if (typeof window === 'undefined') return;
  try {
    const current = getVaultIndex();
    let touched = false;
    const updatedIdx = current.map((r) => {
      if (r.id !== id) return r;
      if (expectedUpdatedAt && r.updatedAt !== expectedUpdatedAt) return r;
      touched = true;
      return syncedRecord;
    });
    if (touched) {
      window.localStorage.setItem(VAULT_INDEX_STORAGE_KEY, JSON.stringify(updatedIdx));
    }
  } catch {
    // non-fatal
  }
}

export async function syncVaultRecordToCloud(
  record: VaultDocumentRecord,
  precompressedBuffer?: ArrayBuffer
): Promise<boolean> {
  if (!supabase || !isSupabaseConfigured()) {
    inFlightUpsertVaultIds.delete(record.id);
    setVaultCloudStatus('local');
    return false;
  }
  inFlightUpsertVaultIds.add(record.id);
  try {
    setVaultCloudStatus('syncing');
    const blobKey = record.blobId || record.id;
    const storagePath = record.storagePath || `blobs/${blobKey}.bin`;

    // Upload binary only if this storage_path is not already present in cloud metadata
    const existingCloudRef = await supabase
      .from(VAULT_TABLE)
      .select('id')
      .eq('storage_path', storagePath)
      .limit(1);

    if (existingCloudRef.error) {
      if (isMissingCloudSchemaError(existingCloudRef.error)) {
        setVaultCloudStatus('setup_needed', 'Run supabase/migrations/002_document_vault.sql for multi-PC sync');
        return false;
      }
    }

    const alreadyUploaded = Array.isArray(existingCloudRef.data) && existingCloudRef.data.length > 0;
    if (!alreadyUploaded) {
      let bufToUpload = precompressedBuffer;
      if (!bufToUpload) {
        const localPayload = await getVaultBlob(blobKey).catch(() => null);
        bufToUpload = localPayload?.data;
      }
      if (!bufToUpload) {
        return false;
      }
      const { error: uploadErr } = await supabase.storage
        .from(VAULT_BUCKET)
        .upload(storagePath, new Blob([bufToUpload], { type: 'application/octet-stream' }), {
          upsert: true,
          contentType: 'application/octet-stream'
        });

      if (uploadErr) {
        if (isMissingCloudSchemaError(uploadErr)) {
          setVaultCloudStatus('setup_needed', 'Create ekdant-docs storage bucket via 002_document_vault.sql');
          return false;
        }
        console.warn('[DocumentVault] Storage upload error:', uploadErr.message);
        setVaultCloudStatus('error', uploadErr.message);
        return false;
      }
    }

    const syncedIso = new Date().toISOString();
    const syncedRecord: VaultDocumentRecord = {
      ...record,
      storagePath,
      cloudSyncedAt: syncedIso
    };

    const { error: dbErr } = await supabase.from(VAULT_TABLE).upsert({
      id: record.id,
      blob_id: blobKey,
      slot: record.slot,
      scope: record.scope,
      invoice_no: record.invoiceNo,
      container_no: record.containerNo || '',
      storage_path: storagePath,
      payload: syncedRecord,
      updated_at: syncedIso
    });

    if (dbErr) {
      if (isMissingCloudSchemaError(dbErr)) {
        setVaultCloudStatus('setup_needed', 'Run supabase/migrations/002_document_vault.sql for multi-PC sync');
        return false;
      }
      console.warn('[DocumentVault] Metadata upsert error:', dbErr.message);
      setVaultCloudStatus('error', dbErr.message);
      return false;
    }

    // Stamp local record with cloudSyncedAt cleanly inside serialized queue
    await enqueueVaultMutation(async () => {
      markVaultRecordCloudSyncedQuietly(record.id, record.updatedAt, syncedRecord);
    });
    setVaultCloudStatus('synced');
    return true;
  } catch (err: any) {
    console.warn('[DocumentVault] Cloud sync exception:', err);
    setVaultCloudStatus('error', err?.message || 'Cloud sync failed');
    return false;
  } finally {
    inFlightUpsertVaultIds.delete(record.id);
  }
}

async function deleteVaultRecordFromCloud(
  target: VaultDocumentRecord,
  remainingLocalIndex?: VaultDocumentRecord[]
): Promise<void> {
  if (!supabase || !isSupabaseConfigured()) return;
  inFlightDeleteVaultIds.add(target.id);
  try {
    await supabase.from(VAULT_TABLE).delete().eq('id', target.id);
    const storagePath = target.storagePath || `blobs/${target.blobId || target.id}.bin`;
    const stillLocal = (remainingLocalIndex || getVaultIndex()).some(
      (r) => (r.storagePath || `blobs/${r.blobId || r.id}.bin`) === storagePath
    );
    if (stillLocal) return;

    const { data: cloudRefs } = await supabase
      .from(VAULT_TABLE)
      .select('id')
      .eq('storage_path', storagePath)
      .limit(1);

    if (!cloudRefs || cloudRefs.length === 0) {
      await supabase.storage.from(VAULT_BUCKET).remove([storagePath]);
    }
  } catch {
    // non-fatal cloud cleanup
  } finally {
    inFlightDeleteVaultIds.delete(target.id);
  }
}

let lastVaultCloudSignature = '';

export async function hydrateVaultFromSupabase(
  options: { silent?: boolean } = {}
): Promise<VaultDocumentRecord[]> {
  const silent = Boolean(options.silent);
  if (!supabase || !isSupabaseConfigured()) {
    setVaultCloudStatus('local');
    return getVaultIndex();
  }

  if (activeVaultHydrationPromise) {
    return activeVaultHydrationPromise;
  }

  activeVaultHydrationPromise = (async () => {
    try {
      // Lightweight signature probe on silent checks so unchanged Vault skips download & UI flicker
      if (silent && lastVaultCloudSignature) {
        const probe = await supabase
          .from(VAULT_TABLE)
          .select('updated_at', { count: 'exact' })
          .order('updated_at', { ascending: false })
          .limit(1);
        if (!probe.error) {
          const probeSig = `${probe.count ?? 0}|${probe.data?.[0]?.updated_at || ''}`;
          if (probeSig === lastVaultCloudSignature) {
            return getVaultIndex();
          }
        }
      }

      if (!silent) {
        setVaultCloudStatus('syncing');
      }
      const { data, error } = await supabase
        .from(VAULT_TABLE)
        .select('*')
        .order('updated_at', { ascending: false });

      if (error) {
        if (isMissingCloudSchemaError(error)) {
          setVaultCloudStatus('setup_needed', 'Run supabase/migrations/002_document_vault.sql for multi-PC sync');
          return getVaultIndex();
        }
        if (!silent) {
          setVaultCloudStatus('error', error.message);
        }
        return getVaultIndex();
      }

      if (Array.isArray(data)) {
        lastVaultCloudSignature = `${data.length}|${data[0]?.updated_at || ''}`;
      }

      const { merged, prunedRecords } = await enqueueVaultMutation(async () => {
        const localRecords = getVaultIndex();
        const cloudById = new Map<string, VaultDocumentRecord>();
        const nowIso = new Date().toISOString();

        if (Array.isArray(data)) {
          data.forEach((row: any) => {
            const cloudRec = (row?.payload || null) as VaultDocumentRecord | null;
            if (!cloudRec || !cloudRec.id) return;
            cloudById.set(cloudRec.id, {
              ...cloudRec,
              storagePath: cloudRec.storagePath || row.storage_path,
              cloudSyncedAt: cloudRec.cloudSyncedAt || row.updated_at || nowIso
            });
          });
        }

        const mergedMap = new Map<string, VaultDocumentRecord>();
        const deletedFromOtherPc: VaultDocumentRecord[] = [];
        let changed = false;

        localRecords.forEach((localRec) => {
          if (inFlightDeleteVaultIds.has(localRec.id)) {
            changed = true;
            return;
          }

          const cloudRec = cloudById.get(localRec.id);
          if (cloudRec) {
            cloudById.delete(localRec.id);
            if ((cloudRec.updatedAt || '') > (localRec.updatedAt || '')) {
              mergedMap.set(localRec.id, cloudRec);
              changed = true;
            } else if ((localRec.updatedAt || '') > (cloudRec.updatedAt || '')) {
              mergedMap.set(localRec.id, localRec);
            } else {
              // Same version: ensure cloudSyncedAt is populated without UI flash
              const nextRec =
                localRec.cloudSyncedAt === cloudRec.cloudSyncedAt
                  ? localRec
                  : { ...localRec, cloudSyncedAt: cloudRec.cloudSyncedAt, storagePath: localRec.storagePath || cloudRec.storagePath };
              mergedMap.set(localRec.id, nextRec);
            }
            return;
          }

          // Absent in cloud response: prune if already synced earlier and not mid-upload
          if (localRec.cloudSyncedAt && !inFlightUpsertVaultIds.has(localRec.id)) {
            deletedFromOtherPc.push(localRec);
            changed = true;
            return;
          }

          // Unsynced local upload / offline creation -> preserve and push
          mergedMap.set(localRec.id, localRec);
        });

        // Add records uploaded by other PCs
        if (cloudById.size > 0) {
          changed = true;
          cloudById.forEach((cloudRec, id) => {
            mergedMap.set(id, cloudRec);
          });
        }

        const sorted = Array.from(mergedMap.values()).sort((a, b) =>
          (b.updatedAt || '').localeCompare(a.updatedAt || '')
        );

        if (changed) {
          saveVaultIndex(sorted);
        } else if (typeof window !== 'undefined') {
          window.localStorage.setItem(VAULT_INDEX_STORAGE_KEY, JSON.stringify(sorted));
        }

        // Remove unreferenced local IndexedDB blobs for records deleted by other PCs
        if (deletedFromOtherPc.length > 0) {
          const activeBlobKeys = new Set(sorted.map((r) => r.blobId || r.id));
          for (const removed of deletedFromOtherPc) {
            const key = removed.blobId || removed.id;
            if (!activeBlobKeys.has(key)) {
              await deleteVaultBlob(key);
            }
          }
        }

        return { merged: sorted, prunedRecords: deletedFromOtherPc };
      });

      // Push any local-only records that haven't been synced to cloud yet
      const unsynced = merged.filter((r) => !r.cloudSyncedAt && !inFlightUpsertVaultIds.has(r.id));
      for (const rec of unsynced) {
        await syncVaultRecordToCloud(rec);
      }

      if (prunedRecords.length > 0 && typeof window !== 'undefined') {
        window.dispatchEvent(new CustomEvent('ekdant-vault-updated'));
      }

      setVaultCloudStatus('synced');
      return getVaultIndex();
    } catch (err: any) {
      setVaultCloudStatus('error', err?.message || 'Cloud hydration failed');
      return getVaultIndex();
    } finally {
      activeVaultHydrationPromise = null;
    }
  })();

  return activeVaultHydrationPromise;
}

function handleVaultRealtimePayload(payload: any): void {
  const eventType = String(payload?.eventType || '').toUpperCase();
  if (eventType === 'DELETE') {
    const deletedId = payload?.old?.id as string | undefined;
    if (!deletedId) return;
    void enqueueVaultMutation(async () => {
      const existing = getVaultIndex();
      const target = existing.find((r) => r.id === deletedId);
      if (!target) return;
      const updated = existing.filter((r) => r.id !== deletedId);
      saveVaultIndex(updated);
      const blobKey = target.blobId || target.id;
      if (!updated.some((r) => (r.blobId || r.id) === blobKey)) {
        await deleteVaultBlob(blobKey);
      }
    });
    return;
  }

  if (eventType === 'INSERT' || eventType === 'UPDATE') {
    const row = payload?.new as any;
    const cloudRec = row?.payload as VaultDocumentRecord | undefined;
    if (!cloudRec?.id || inFlightDeleteVaultIds.has(cloudRec.id)) return;

    const enriched: VaultDocumentRecord = {
      ...cloudRec,
      storagePath: cloudRec.storagePath || row?.storage_path,
      cloudSyncedAt: cloudRec.cloudSyncedAt || row?.updated_at || new Date().toISOString()
    };

    void enqueueVaultMutation(async () => {
      const existing = getVaultIndex();
      const idx = existing.findIndex((r) => r.id === enriched.id);
      if (idx === -1) {
        const next = [enriched, ...existing].sort((a, b) =>
          (b.updatedAt || '').localeCompare(a.updatedAt || '')
        );
        saveVaultIndex(next);
        return;
      }

      const localRec = existing[idx];
      if ((enriched.updatedAt || '') < (localRec.updatedAt || '')) return;
      if (
        localRec.updatedAt === enriched.updatedAt &&
        localRec.cloudSyncedAt === enriched.cloudSyncedAt
      ) {
        return;
      }

      const next = [...existing];
      next[idx] = enriched;
      next.sort((a, b) => (b.updatedAt || '').localeCompare(a.updatedAt || ''));
      saveVaultIndex(next);
    });
  }
}

let activeVaultRealtimeRefs = 0;
let vaultRealtimeChannel: any = null;
let removeVaultWindowListeners: (() => void) | null = null;
let lastVaultCatchUpAtMs = 0;

/**
 * Subscribes to live Supabase Realtime postgres_changes on cfs_document_vault
 * and triggers throttled focus/visibility/online catch-up hydration across PCs.
 */
export function subscribeVaultRealtime(): () => void {
  if (typeof window === 'undefined') return () => {};
  activeVaultRealtimeRefs += 1;

  if (activeVaultRealtimeRefs === 1 && supabase && isSupabaseConfigured()) {
    const client = supabase;
    vaultRealtimeChannel = client
      .channel('ekdant-vault-live-sync')
      .on(
        'postgres_changes',
        { event: '*', schema: 'public', table: VAULT_TABLE },
        (payload) => handleVaultRealtimePayload(payload)
      )
      .subscribe((status) => {
        if (status === 'SUBSCRIBED') {
          setVaultCloudStatus('synced');
        }
      });

    const triggerCatchUpHydration = () => {
      const now = Date.now();
      if (now - lastVaultCatchUpAtMs < 3000) return;
      lastVaultCatchUpAtMs = now;
      void hydrateVaultFromSupabase({ silent: true });
    };

    const handleVisibility = () => {
      if (document.visibilityState === 'visible') {
        triggerCatchUpHydration();
      }
    };

    window.addEventListener('focus', triggerCatchUpHydration);
    window.addEventListener('online', triggerCatchUpHydration);
    document.addEventListener('visibilitychange', handleVisibility);

    removeVaultWindowListeners = () => {
      window.removeEventListener('focus', triggerCatchUpHydration);
      window.removeEventListener('online', triggerCatchUpHydration);
      document.removeEventListener('visibilitychange', handleVisibility);
    };

    lastVaultCatchUpAtMs = Date.now();
    void hydrateVaultFromSupabase();
  }

  return () => {
    activeVaultRealtimeRefs = Math.max(0, activeVaultRealtimeRefs - 1);
    if (activeVaultRealtimeRefs === 0) {
      if (vaultRealtimeChannel && supabase) {
        void supabase.removeChannel(vaultRealtimeChannel);
        vaultRealtimeChannel = null;
      }
      if (removeVaultWindowListeners) {
        removeVaultWindowListeners();
        removeVaultWindowListeners = null;
      }
    }
  };
}

export interface ResolvedInvoiceVaultSlot {
  definition: VaultSlotDefinition;
  document: VaultDocumentRecord | null;
  documents: VaultDocumentRecord[];
  sharedViaContainer: boolean;
}

export function resolveVaultSlotsForInvoice(
  entry: CFSLedgerEntry,
  indexArg?: VaultDocumentRecord[]
): ResolvedInvoiceVaultSlot[] {
  const index = indexArg || getVaultIndex();
  const invKey = cleanCode(entry.customInvoiceNo);
  const entryContainers = getInvoiceContainerNumbers(entry);

  return VAULT_DOC_SLOTS.map((definition) => {
    const matches = index.filter((doc) => {
      const slotMatches =
        doc.slot === definition.slot ||
        (definition.slot === 'CLP' && doc.slot === 'LOADING_SHEET');
      if (!slotMatches) return false;
      if (definition.scope === 'INVOICE') {
        return (
          Boolean(invKey) &&
          (cleanCode(doc.invoiceNo) === invKey ||
            doc.linkedInvoiceNos.some((n) => cleanCode(n) === invKey))
        );
      }
      // CONTAINER-scoped document: matches linked invoice OR matching container number
      const byInvoice =
        Boolean(invKey) &&
        (cleanCode(doc.invoiceNo) === invKey ||
          doc.linkedInvoiceNos.some((n) => cleanCode(n) === invKey));
      const docCont = cleanCode(doc.containerNo);
      const byContainer = Boolean(docCont && entryContainers.includes(docCont));
      return byInvoice || byContainer;
    });

    // Latest uploaded/generated match wins as primary, while preserving all container files
    const sortedMatches = [...matches].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    const best = sortedMatches[0] || null;
    const sharedViaContainer = Boolean(
      best &&
        definition.scope === 'CONTAINER' &&
        (best.linkedInvoiceNos.length > 1 ||
          (cleanCode(best.invoiceNo) && cleanCode(best.invoiceNo) !== invKey))
    );

    return {
      definition,
      document: best,
      documents: sortedMatches,
      sharedViaContainer
    };
  });
}

export async function deleteVaultDocument(id: string): Promise<void> {
  const { target, nextIndex } = await enqueueVaultMutation(async () => {
    const existing = getVaultIndex();
    const deleted = existing.find((r) => r.id === id);
    const updated = existing.filter((r) => r.id !== id);
    saveVaultIndex(updated);
    if (deleted) {
      const targetBlobKey = deleted.blobId || deleted.id;
      const stillReferenced = updated.some((r) => (r.blobId || r.id) === targetBlobKey);
      if (!stillReferenced) {
        await deleteVaultBlob(targetBlobKey);
      }
    }
    return { target: deleted, nextIndex: updated };
  });

  if (target) {
    recordUserActivity('Vault Doc Removed', `${target.invoiceNo || target.containerNo || 'Doc'} • ${target.fileName}`);
    logAppActivity({
      category: 'VAULT',
      action: 'Vault Document Deleted',
      summary: `Removed ${target.slot} document "${target.fileName}" from Vault`,
      invoiceNo: target.invoiceNo,
      containerNo: target.containerNo,
      customer: target.customer,
      details: { slot: target.slot, fileName: target.fileName }
    });
    await deleteVaultRecordFromCloud(target, nextIndex);
  }
}

export async function loadVaultDocumentBlob(id: string): Promise<{
  blob: Blob;
  fileName: string;
  mimeType: string;
  record: VaultDocumentRecord | null;
}> {
  const record = getVaultIndex().find((r) => r.id === id) || null;
  const blobKey = record?.blobId || id;
  let payload = await getVaultBlob(blobKey);
  if (!payload && blobKey !== id) {
    payload = await getVaultBlob(id);
  }

  // Lazy Multi-PC Cloud Download: fetch compressed bytes on first View/Print/Download and cache in IndexedDB
  if (!payload && record && supabase && isSupabaseConfigured()) {
    const storagePath = record.storagePath || `blobs/${blobKey}.bin`;
    const { data, error } = await supabase.storage.from(VAULT_BUCKET).download(storagePath);
    if (error || !data) {
      throw new Error(error?.message || 'Document binary not found in Supabase cloud vault.');
    }
    const downloadedBuf = await data.arrayBuffer();
    payload = {
      id: blobKey,
      data: downloadedBuf,
      compressionType: record.compressionType || 'gzip',
      mimeType: record.mimeType || inferMimeTypeFromFileName(record.fileName),
      fileName: record.fileName
    };
    await putVaultBlob(payload);
  }

  if (!payload) {
    throw new Error('Document binary not found in local IndexedDB vault.');
  }
  const originalBuffer = await decompressArrayBuffer(payload.data, payload.compressionType);
  const mimeType = payload.mimeType || record?.mimeType || inferMimeTypeFromFileName(payload.fileName);
  return {
    blob: new Blob([originalBuffer], { type: mimeType }),
    fileName: payload.fileName || record?.fileName || 'document',
    mimeType,
    record
  };
}

export async function downloadVaultDocument(id: string): Promise<void> {
  const { blob, fileName, record } = await loadVaultDocumentBlob(id);
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = fileName;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  setTimeout(() => URL.revokeObjectURL(url), 1000);
  logAppActivity({
    category: 'VAULT',
    action: 'Vault Document Downloaded',
    summary: `Downloaded "${fileName}" from Docs Vault`,
    invoiceNo: record?.invoiceNo,
    containerNo: record?.containerNo,
    customer: record?.customer,
    details: { slot: record?.slot, fileName }
  });
}

export function buildSpreadsheetHtmlDocument(buffer: ArrayBuffer, title: string): string {
  const wb = XLSX.read(buffer, { type: 'array' });
  const escapeHtml = (val: string): string =>
    val.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

  const sections = wb.SheetNames.map((name) => {
    const ws = wb.Sheets[name];
    if (!ws || !ws['!ref']) {
      return '';
    }
    const htmlTable = XLSX.utils.sheet_to_html(ws, { editable: false });
    return `
      <section class="sheet-section">
        <h3 class="sheet-title">${escapeHtml(name)}</h3>
        <div class="table-wrap">${htmlTable}</div>
      </section>
    `;
  })
    .filter(Boolean)
    .join('');

  const bodyContent = sections || '<p style="color:#64748b;">No cell data found in this workbook.</p>';

  return `<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8" />
  <title>${escapeHtml(title)}</title>
  <style>
    body { font-family: Arial, sans-serif; color: #111; margin: 16px; font-size: 11px; }
    .sheet-section { margin-bottom: 24px; page-break-after: auto; }
    .sheet-title { font-size: 13px; margin: 0 0 8px 0; padding-bottom: 4px; border-bottom: 2px solid #1e293b; }
    table { border-collapse: collapse; width: 100%; }
    td, th { border: 1px solid #cbd5e1; padding: 4px 6px; text-align: left; white-space: nowrap; }
    @media print { body { margin: 8mm; } }
  </style>
</head>
<body>${bodyContent}</body>
</html>`;
}

export function getVaultStorageStats(indexOverride?: VaultDocumentRecord[]): {
  count: number;
  uniqueCount: number;
  originalBytes: number;
  compressedBytes: number;
  savedPercent: number;
} {
  const index = indexOverride ?? getVaultIndex();
  const seenKeys = new Set<string>();
  let originalBytes = 0;
  let compressedBytes = 0;

  index.forEach((r) => {
    const dedupKey = r.blobId || `${r.fileName}__${r.originalSize}__${r.compressedSize}`;
    if (!seenKeys.has(dedupKey)) {
      seenKeys.add(dedupKey);
      originalBytes += r.originalSize || 0;
      compressedBytes += r.compressedSize || 0;
    }
  });

  const savedPercent =
    originalBytes > 0
      ? Math.max(0, Math.round(((originalBytes - compressedBytes) / originalBytes) * 100))
      : 0;
  return {
    count: seenKeys.size,
    uniqueCount: seenKeys.size,
    originalBytes,
    compressedBytes,
    savedPercent
  };
}

export function formatBytesCompact(bytes: number): string {
  if (!bytes || bytes <= 0) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

export interface ClassifyInwardFilesResult<T extends { name: string }> {
  matchedFiles: T[];
  invoiceFile: T | null;
  packingListFile: T | null;
}

const isPackingOnlyFileName = (name: string): boolean => {
  const lower = name.toLowerCase();
  const hasPackingKeyword =
    /packing|pack[_\s-]*list/i.test(lower) ||
    /(^|[^a-z0-9])p\.?l\.?([^a-z0-9]|$)/i.test(lower);
  const hasInvoiceKeyword =
    /(^|[^a-z0-9])inv(oice)?([^a-z0-9]|$)|commercial/i.test(lower);
  return hasPackingKeyword && !hasInvoiceKeyword;
};

const isPackingCapableFileName = (name: string): boolean =>
  /packing|pack[_\s-]*list/i.test(name.toLowerCase()) ||
  /(^|[^a-z0-9])p\.?l\.?([^a-z0-9]|$)/i.test(name.toLowerCase());

/**
 * Resolves which uploaded file(s) map to a given invoice and separates Invoice vs Packing List
 * (or maps a single combined Excel/PDF file to both slots when packing list data is present).
 */
export function classifyInwardFilesForEntry<T extends { name: string }>(
  entry: CFSLedgerEntry,
  files: T[],
  isFinalMode: boolean
): ClassifyInwardFilesResult<T> {
  if (!files || files.length === 0) {
    return { matchedFiles: [], invoiceFile: null, packingListFile: null };
  }

  const invClean = cleanCode(entry.customInvoiceNo);
  const explicitSourceFiles = new Set(
    (entry.sourceShipmentJson?.sourceFiles || []).map((f) => f.trim().toLowerCase()).filter(Boolean)
  );
  const palletSourceFiles = new Set(
    (entry.sourceShipmentJson?.pallets || []).map((p) => String(p.sourceFile || '').trim().toLowerCase()).filter(Boolean)
  );
  const finalSourceFiles = isFinalMode
    ? new Set(
        (entry.finalInvoice?.sourceShipmentJson?.sourceFiles || [])
          .concat(
            (entry.finalInvoice?.sourceShipmentJson?.pallets || []).map((p) => String(p.sourceFile || ''))
          )
          .map((f) => f.trim().toLowerCase())
          .filter(Boolean)
      )
    : new Set<string>();

  let matchedFiles = files.filter((f) => {
    const fLower = f.name.trim().toLowerCase();
    const fClean = cleanCode(f.name);
    if (isFinalMode && finalSourceFiles.has(fLower)) return true;
    if (!isFinalMode && (explicitSourceFiles.has(fLower) || palletSourceFiles.has(fLower))) return true;
    if (invClean && fClean.includes(invClean)) return true;
    return false;
  });

  if (matchedFiles.length === 0) {
    matchedFiles = files;
  }

  const hasPackingData = isFinalMode
    ? Boolean(
        (entry.finalInvoice?.pallets && entry.finalInvoice.pallets.length > 0) ||
        entry.finalInvoice?.sourceShipmentJson?.packingListFound
      )
    : Boolean(
        entry.sourceShipmentJson?.packingListFound ||
        (entry.sourceShipmentJson?.pallets && entry.sourceShipmentJson.pallets.length > 0) ||
        (entry.pallets && entry.pallets.length > 0)
      );

  if (matchedFiles.length === 1) {
    const onlyFile = matchedFiles[0];
    const strictPackingOnly = isPackingOnlyFileName(onlyFile.name);
    const invoiceFile = strictPackingOnly ? null : onlyFile;
    const packingListFile =
      strictPackingOnly || hasPackingData || isPackingCapableFileName(onlyFile.name)
        ? onlyFile
        : null;
    return { matchedFiles, invoiceFile, packingListFile };
  }

  // Multiple matched files: pair separate Invoice & Packing List files cleanly
  const explicitPackingFile =
    matchedFiles.find((f) => isPackingOnlyFileName(f.name)) ||
    matchedFiles.find((f) => isPackingCapableFileName(f.name) && matchedFiles.some((other) => other !== f && !isPackingOnlyFileName(other.name))) ||
    null;

  const invoiceFile =
    matchedFiles.find((f) => f !== explicitPackingFile && !isPackingOnlyFileName(f.name)) ||
    matchedFiles.find((f) => f !== explicitPackingFile) ||
    (isPackingOnlyFileName(matchedFiles[0].name) ? null : matchedFiles[0]);

  const packingListFile =
    explicitPackingFile ||
    (hasPackingData ? invoiceFile : null);

  return { matchedFiles, invoiceFile, packingListFile };
}

export async function archiveInwardFilesToVault(
  entry: CFSLedgerEntry,
  files: File[],
  isFinalMode: boolean
): Promise<VaultDocumentRecord[]> {
  if (!files || files.length === 0 || !entry.customInvoiceNo) return [];
  const { invoiceFile, packingListFile } = classifyInwardFilesForEntry(entry, files, isFinalMode);
  const saved: VaultDocumentRecord[] = [];
  const primarySlot: VaultDocSlot = isFinalMode ? 'FINAL_INVOICE' : 'CARTING_INVOICE';

  if (invoiceFile) {
    saved.push(
      await saveDocumentToVault({
        slot: primarySlot,
        invoiceNo: entry.customInvoiceNo,
        linkedInvoiceNos: [entry.customInvoiceNo],
        customer: entry.customer,
        fileOrBlob: invoiceFile,
        fileName: invoiceFile.name,
        mimeType: invoiceFile.type,
        source: 'UPLOADED',
        suppressActivityLog: true
      })
    );
  }

  if (packingListFile) {
    saved.push(
      await saveDocumentToVault({
        slot: 'PACKING_LIST',
        invoiceNo: entry.customInvoiceNo,
        linkedInvoiceNos: [entry.customInvoiceNo],
        customer: entry.customer,
        fileOrBlob: packingListFile,
        fileName: packingListFile.name,
        mimeType: packingListFile.type,
        source: 'UPLOADED',
        suppressActivityLog: true
      })
    );
  }

  return saved;
}

/**
 * Generates/archives a Dispatch DG or BL HTML manifest directly into the 8-Document Vault
 * (linked across all invoices in the dispatch) with zero activity log noise.
 */
export function archiveGeneratedManifestToVault(
  docType: 'DG' | 'BL',
  targetShipment: {
    invoiceNumbers?: string[];
    bookingNumber?: string;
    shipperReference?: string;
    containerNumber?: string;
    consigneeName?: string;
  },
  html: string,
  appendContainerToFileName = false
): void {
  const invList = (targetShipment.invoiceNumbers || [])
    .map((n) => String(n || '').trim())
    .filter(Boolean);
  const primaryInv = invList[0] || targetShipment.bookingNumber || targetShipment.shipperReference || '';
  if (!primaryInv || !html) return;
  const blob = new Blob([html], { type: 'text/html' });
  const cleanCont = (targetShipment.containerNumber || '').trim();
  const safeInv = primaryInv.replace(/[^a-zA-Z0-9-_]/g, '_');
  const safeContSuffix =
    appendContainerToFileName && docType === 'DG' && cleanCont && cleanCont !== '---'
      ? `_${cleanCont.replace(/[^a-zA-Z0-9-_]/g, '_')}`
      : '';
  void saveDocumentToVault({
    slot: docType === 'DG' ? 'DG_DECLARATION' : 'BILL_OF_LADING',
    invoiceNo: primaryInv,
    linkedInvoiceNos: invList.length > 0 ? invList : [primaryInv],
    containerNo: cleanCont && cleanCont !== '---' ? cleanCont : undefined,
    customer: targetShipment.consigneeName,
    fileOrBlob: blob,
    fileName: `${docType}_Manifest_${safeInv}${safeContSuffix}.html`,
    mimeType: 'text/html',
    source: 'GENERATED',
    suppressActivityLog: true
  });
}

export interface DispatchVaultGroup {
  dispatchKey: string;
  customer: string;
  pod: string;
  stuffingDate: string;
  invoiceNumbers: string[];
  invoices: CFSLedgerEntry[];
  containers: string[];
  shippingBills: Array<{ number: string; date: string }>;
  invoiceDocs: Record<
    string,
    {
      CARTING_INVOICE: VaultDocumentRecord | null;
      PACKING_LIST: VaultDocumentRecord | null;
      FINAL_INVOICE: VaultDocumentRecord | null;
      TAX_INVOICE: VaultDocumentRecord | null;
    }
  >;
  sbDocs: VaultDocumentRecord[];
  blDoc: VaultDocumentRecord | null;
  containerDocs: Record<
    string,
    {
      DG_DECLARATION: VaultDocumentRecord | null;
      CLP: VaultDocumentRecord | null;
      VGM: VaultDocumentRecord | null;
    }
  >;
  totalDocsCount: number;
}

export interface DispatchVaultBundle {
  dispatches: DispatchVaultGroup[];
  pendingInvoices: CFSLedgerEntry[];
}

export function buildDispatchVaultGroups(
  entries: CFSLedgerEntry[],
  vaultIndexArg?: VaultDocumentRecord[]
): DispatchVaultBundle {
  const vaultIndex = vaultIndexArg || getVaultIndex();
  const dispatchedRecords = getDispatchedContainers();
  const entryByInv = new Map<string, CFSLedgerEntry>();
  entries.forEach((e) => {
    const k = cleanCode(e.customInvoiceNo);
    if (k) entryByInv.set(k, e);
  });

  // Group DispatchedContainerRecord by (customer, stuffingDate || dispatchedAt date)
  const rawGroups = new Map<
    string,
    {
      customer: string;
      pod: string;
      stuffingDate: string;
      containers: Set<string>;
      invSet: Set<string>;
      sbMap: Map<string, { number: string; date: string }>;
      sortKey: string;
    }
  >();

  dispatchedRecords.forEach((rec) => {
    const cust = (rec.consigneeName || 'CUSTOMER').trim();
    const sDate = (rec.stuffingDate || rec.dispatchedAt?.slice(0, 10) || '').trim();
    const key = `disp::${cust.toUpperCase()}::${sDate}`;
    let grp = rawGroups.get(key);
    if (!grp) {
      grp = {
        customer: cust,
        pod: (rec.shipmentSnapshot?.portOfDischarge || '').trim(),
        stuffingDate: sDate,
        containers: new Set<string>(),
        invSet: new Set<string>(),
        sbMap: new Map<string, { number: string; date: string }>(),
        sortKey: rec.dispatchedAt || sDate
      };
      rawGroups.set(key, grp);
    }
    if (rec.containerNumber) grp.containers.add(rec.containerNumber.trim().toUpperCase());
    (rec.invoiceNumbers || []).forEach((inv) => {
      const clean = String(inv || '').trim();
      if (clean) grp!.invSet.add(clean);
    });
    const sbPairs = parseShippingBillPairs(rec.shippingBillNumbers, rec.shippingBillDate, rec.shippingBillEntries);
    sbPairs.forEach((p) => {
      const num = p.number.trim();
      if (num && !grp!.sbMap.has(num)) {
        grp!.sbMap.set(num, { number: num, date: p.date.trim() });
      }
    });
  });

  // Fallback for ledger entries marked stuffed without a DispatchedContainerRecord
  const coveredInvKeys = new Set<string>();
  rawGroups.forEach((g) => {
    g.invSet.forEach((inv) => coveredInvKeys.add(cleanCode(inv)));
  });

  entries.forEach((e) => {
    const isDispatched = (e.actualStuffedPallets || 0) > 0 || (e.pallets || []).some((p) => p.status === 'STUFFED_DISPATCHED');
    if (!isDispatched) return;
    const invKey = cleanCode(e.customInvoiceNo);
    if (coveredInvKeys.has(invKey)) return;

    const cust = (e.customer || 'CUSTOMER').trim();
    const sDate = (e.stuffingDate || '').trim() || 'DISPATCHED';
    const key = `disp::${cust.toUpperCase()}::${sDate}`;
    let grp = rawGroups.get(key);
    if (!grp) {
      grp = {
        customer: cust,
        pod: (e.pod || '').trim(),
        stuffingDate: sDate,
        containers: new Set<string>(),
        invSet: new Set<string>(),
        sbMap: new Map<string, { number: string; date: string }>(),
        sortKey: e.updatedAt || sDate
      };
      rawGroups.set(key, grp);
    }
    grp.invSet.add(e.customInvoiceNo);
    getInvoiceContainerNumbers(e).forEach((c) => grp!.containers.add(c));
    parseShippingBillPairs(e.shippingBillNo, e.shippingBillDate).forEach((p) => {
      const num = p.number.trim();
      if (num && !grp!.sbMap.has(num)) {
        grp!.sbMap.set(num, { number: num, date: p.date.trim() });
      }
    });
    coveredInvKeys.add(invKey);
  });

  const sortedVault = [...vaultIndex].sort((a, b) => (b.updatedAt || '').localeCompare(a.updatedAt || ''));

  const findInvoiceSlotDoc = (invNo: string, slot: VaultDocSlot): VaultDocumentRecord | null => {
    const ik = cleanCode(invNo);
    if (!ik) return null;
    return (
      sortedVault.find(
        (d) =>
          d.slot === slot &&
          (cleanCode(d.invoiceNo) === ik || d.linkedInvoiceNos.some((n) => cleanCode(n) === ik))
      ) || null
    );
  };

  const dispatches: DispatchVaultGroup[] = [];
  rawGroups.forEach((grp, dispatchKey) => {
    const invoiceNumbers = Array.from(grp.invSet);
    const invKeys = new Set(invoiceNumbers.map((i) => cleanCode(i)));
    const invoices = invoiceNumbers
      .map((i) => entryByInv.get(cleanCode(i)))
      .filter((e): e is CFSLedgerEntry => Boolean(e));

    // Also pull any container numbers from matching ledger entries if missing
    invoices.forEach((e) => {
      getInvoiceContainerNumbers(e).forEach((c) => grp.containers.add(c));
      if (grp.sbMap.size === 0) {
        parseShippingBillPairs(e.shippingBillNo, e.shippingBillDate).forEach((p) => {
          const num = p.number.trim();
          if (num && !grp.sbMap.has(num)) grp.sbMap.set(num, { number: num, date: p.date.trim() });
        });
      }
    });

    const containers = Array.from(grp.containers);
    const contKeys = new Set(containers.map((c) => cleanCode(c)));
    const uniqueDocIds = new Set<string>();

    const invoiceDocs: DispatchVaultGroup['invoiceDocs'] = {};
    invoiceNumbers.forEach((inv) => {
      const cart = findInvoiceSlotDoc(inv, 'CARTING_INVOICE');
      const pack = findInvoiceSlotDoc(inv, 'PACKING_LIST');
      const fin = findInvoiceSlotDoc(inv, 'FINAL_INVOICE');
      const tax = findInvoiceSlotDoc(inv, 'TAX_INVOICE');
      [cart, pack, fin, tax].forEach((d) => {
        if (d) uniqueDocIds.add(d.id);
      });
      invoiceDocs[inv] = {
        CARTING_INVOICE: cart,
        PACKING_LIST: pack,
        FINAL_INVOICE: fin,
        TAX_INVOICE: tax
      };
    });

    const sbDocs = sortedVault.filter(
      (d) =>
        d.slot === 'SHIPPING_BILL' &&
        (invKeys.has(cleanCode(d.invoiceNo)) || d.linkedInvoiceNos.some((n) => invKeys.has(cleanCode(n))))
    );
    sbDocs.forEach((d) => uniqueDocIds.add(d.id));

    const blDoc =
      sortedVault.find(
        (d) =>
          d.slot === 'BILL_OF_LADING' &&
          (invKeys.has(cleanCode(d.invoiceNo)) ||
            d.linkedInvoiceNos.some((n) => invKeys.has(cleanCode(n))) ||
            (d.containerNo && contKeys.has(cleanCode(d.containerNo))))
      ) || null;
    if (blDoc) uniqueDocIds.add(blDoc.id);

    const containerDocs: DispatchVaultGroup['containerDocs'] = {};
    containers.forEach((cont) => {
      const ck = cleanCode(cont);
      const matchContDoc = (slot: VaultDocSlot) => {
        const match =
          sortedVault.find((d) => {
            const slotOk = d.slot === slot || (slot === 'CLP' && d.slot === 'LOADING_SHEET');
            if (!slotOk) return false;
            const dc = cleanCode(d.containerNo);
            if (dc && dc === ck) return true;
            if (!dc && containers.length === 1) {
              return invKeys.has(cleanCode(d.invoiceNo)) || d.linkedInvoiceNos.some((n) => invKeys.has(cleanCode(n)));
            }
            return false;
          }) || null;
        if (match) uniqueDocIds.add(match.id);
        return match;
      };
      containerDocs[cont] = {
        DG_DECLARATION: matchContDoc('DG_DECLARATION'),
        CLP: matchContDoc('CLP'),
        VGM: matchContDoc('VGM')
      };
    });

    dispatches.push({
      dispatchKey,
      customer: grp.customer,
      pod: grp.pod,
      stuffingDate: grp.stuffingDate,
      invoiceNumbers,
      invoices,
      containers,
      shippingBills: Array.from(grp.sbMap.values()),
      invoiceDocs,
      sbDocs,
      blDoc,
      containerDocs,
      totalDocsCount: uniqueDocIds.size
    });
  });

  dispatches.sort((a, b) => (b.stuffingDate || '').localeCompare(a.stuffingDate || ''));

  const pendingInvoices = entries.filter((e) => {
    const ik = cleanCode(e.customInvoiceNo);
    const isStuffed = (e.actualStuffedPallets || 0) > 0 || (e.pallets || []).some((p) => p.status === 'STUFFED_DISPATCHED');
    return !isStuffed && !coveredInvKeys.has(ik);
  });

  return { dispatches, pendingInvoices };
}
