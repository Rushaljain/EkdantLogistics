import { describe, it, expect } from 'vitest';
import { resolveShipmentFieldsForEntry, recomputeCFSDerivedFields } from '../inventoryStore.ts';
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

  it('prefers explicit invoiceNo tags on ShippingBillPair when fewer SBs than invoices share a container', () => {
    const shipment = {
      pallets: [
        { id: 'p1', palletNumber: '1', invoiceNumber: 'CHW000437' },
        { id: 'p2', palletNumber: '2', invoiceNumber: 'TAL000354' }
      ],
      containers: [
        {
          id: 'c1',
          containerNumber: 'BWLU2105974',
          sealNumber: '138124',
          assignedPalletIds: ['p1', 'p2'],
          palletIndices: [0, 1],
          shippingBillEntries: [
            { number: '9648127', date: '16/12/2026', invoiceNo: 'CHW000437' },
            { number: '9223871', date: '03/12/2026', invoiceNo: 'TAL000354' }
          ]
        }
      ]
    } as unknown as ExtractedShipmentJSON;

    const e1 = { id: 'e1', customInvoiceNo: 'CHW000437', pallets: [{ id: 'p1', palletNumber: '1' }] } as unknown as CFSLedgerEntry;
    const e2 = { id: 'e2', customInvoiceNo: 'TAL000354', pallets: [{ id: 'p2', palletNumber: '2' }] } as unknown as CFSLedgerEntry;

    expect(resolveShipmentFieldsForEntry(e1, shipment).shippingBillNo).toBe('9648127');
    expect(resolveShipmentFieldsForEntry(e2, shipment).shippingBillNo).toBe('9223871');
  });
});

describe('recomputeCFSDerivedFields (remarks & un-arrived ageing)', () => {
  it('transitions stale Carting In-Progress remarks to DONE once fully dispatched', () => {
    const entry = {
      id: 'e1',
      customInvoiceNo: 'TAL000311',
      invoicedPallets: 2,
      invoicedBatteries: 200,
      actualReceivedPallets: 2,
      actualReceivedBatteries: 200,
      actualStuffedPallets: 2,
      actualStuffedBatteries: 200,
      remarks: 'Carting In-Progress',
      pallets: [
        { id: 'p1', palletNumber: '1', status: 'STUFFED_DISPATCHED', invoicedBatteries: 100, receivedBatteries: 100 },
        { id: 'p2', palletNumber: '2', status: 'STUFFED_DISPATCHED', invoicedBatteries: 100, receivedBatteries: 100 }
      ]
    } as unknown as CFSLedgerEntry;

    const recomputed = recomputeCFSDerivedFields(entry);
    expect(recomputed.remarks).toBe('DONE');
  });

  it('keeps daysInCFS at 0 when no stock has arrived at CFS yet', () => {
    const entry = {
      id: 'e2',
      customInvoiceNo: 'CHW000470',
      invoicedPallets: 2,
      invoicedBatteries: 85,
      actualReceivedPallets: 0,
      actualReceivedBatteries: 0,
      actualStuffedPallets: 0,
      actualStuffedBatteries: 0,
      cartingInDate: '22.12.2026',
      pallets: [
        { id: 'p1', palletNumber: '1', status: 'PENDING_GATE_IN', invoicedBatteries: 85, receivedBatteries: 0 }
      ]
    } as unknown as CFSLedgerEntry;

    const recomputed = recomputeCFSDerivedFields(entry);
    expect(recomputed.daysInCFS).toBe(0);
  });
});
