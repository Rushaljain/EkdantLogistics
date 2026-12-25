import { describe, it, expect } from 'vitest';
import { buildUndoDispatchPreview } from '../inventoryStore.ts';
import type { CFSLedgerEntry } from '../../types/index.ts';

describe('buildUndoDispatchPreview', () => {
  it('collects all invoices and pallets sharing the undone dispatch container', () => {
    const entries = [
      {
        id: 'e1',
        customInvoiceNo: 'TAL000353',
        customer: 'EINT AUTOMOTIVE LLC',
        containerNo: 'BWLU2101388',
        pallets: [
          { id: 'p1', palletNumber: '353-1', status: 'STUFFED_DISPATCHED', containerNo: 'BWLU2101388', receivedBatteries: 100 },
          { id: 'p2', palletNumber: '353-2', status: 'STUFFED_DISPATCHED', containerNo: 'BWLU2101388', receivedBatteries: 120 }
        ]
      },
      {
        id: 'e2',
        customInvoiceNo: 'CHW000436',
        customer: 'EINT AUTOMOTIVE LLC',
        containerNo: 'BWLU2101388',
        pallets: [
          { id: 'p3', palletNumber: '436-1', status: 'STUFFED_DISPATCHED', containerNo: 'BWLU2101388', receivedBatteries: 80 }
        ]
      },
      {
        id: 'e3',
        customInvoiceNo: 'CHW000437',
        customer: 'EINT AUTOMOTIVE LLC',
        containerNo: 'BWLU2105974',
        pallets: [
          { id: 'p4', palletNumber: '437-1', status: 'STUFFED_DISPATCHED', containerNo: 'BWLU2105974', receivedBatteries: 90 }
        ]
      }
    ] as unknown as CFSLedgerEntry[];

    const preview = buildUndoDispatchPreview(entries, {
      customInvoiceNo: 'TAL000353',
      ledgerEntryId: 'e1',
      containerNo: 'BWLU2101388'
    });

    expect(preview.containerNos).toEqual(['BWLU2101388']);
    expect(preview.items).toHaveLength(2);
    expect(preview.items.map((i) => i.customInvoiceNo)).toEqual(['TAL000353', 'CHW000436']);
    expect(preview.items[0].palletNumbers).toEqual(['353-1', '353-2']);
    expect(preview.items[1].palletNumbers).toEqual(['436-1']);
    expect(preview.totalPallets).toBe(3);
    expect(preview.totalUnits).toBe(300);
  });
});
