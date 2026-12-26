import { describe, it, expect } from 'vitest';
import { resolveShipmentFieldsForEntry } from '../inventoryStore.ts';
import { formatPairedShippingBillsForDoc } from '../containerPlanHelpers.ts';
import type { CFSLedgerEntry, ExtractedShipmentJSON } from '../../types/index.ts';

describe('resolveShipmentFieldsForEntry (per-invoice scoping)', () => {
  it('assigns only the container(s), seal(s), and shipping bills holding that invoice pallets', () => {
    const shipment = {
      containerNumber: 'GCXU2368680, BEAU2876406',
      sealNumber: 'J1245780, J1245773',
      shippingBillNumbers: '9840943, 9841135',
      shippingBillDate: '22/12/2026, 24/12/2026',
      pallets: [
        { id: 'plt-a1', palletNumber: '101', invoiceNumber: 'INV-A' },
        { id: 'plt-b1', palletNumber: '201', invoiceNumber: 'INV-B' }
      ],
      containers: [
        {
          id: 'c1',
          containerNumber: 'GCXU2368680',
          sealNumber: 'J1245780',
          assignedPalletIds: ['101'],
          palletIndices: [0],
          shippingBillEntries: [{ number: '9840943', date: '22/12/2026' }]
        },
        {
          id: 'c2',
          containerNumber: 'BEAU2876406',
          sealNumber: 'J1245773',
          assignedPalletIds: ['201'],
          palletIndices: [1],
          shippingBillEntries: [{ number: '9841135', date: '24/12/2026' }]
        }
      ]
    } as unknown as ExtractedShipmentJSON;

    const entryA = {
      id: 'eA',
      customInvoiceNo: 'INV-A',
      pallets: [{ id: 'plt-a1', palletNumber: '101' }]
    } as unknown as CFSLedgerEntry;

    const entryB = {
      id: 'eB',
      customInvoiceNo: 'INV-B',
      pallets: [{ id: 'plt-b1', palletNumber: '201' }]
    } as unknown as CFSLedgerEntry;

    const resA = resolveShipmentFieldsForEntry(entryA, shipment);
    expect(resA.containerNo).toBe('GCXU2368680');
    expect(resA.sealNo).toBe('J1245780');
    expect(resA.shippingBillNo).toBe('9840943');
    expect(resA.shippingBillDate).toBe('22/12/2026');
    expect(formatPairedShippingBillsForDoc(resA.shippingBillNo, resA.shippingBillDate)).toBe('9840943 DT. 22/12/2026');

    const resB = resolveShipmentFieldsForEntry(entryB, shipment);
    expect(resB.containerNo).toBe('BEAU2876406');
    expect(resB.sealNo).toBe('J1245773');
    expect(resB.shippingBillNo).toBe('9841135');
    expect(resB.shippingBillDate).toBe('24/12/2026');
  });
});
