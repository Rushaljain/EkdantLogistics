import { describe, it, expect } from 'vitest';
import {
  findSavedPlanOverlapForShipment,
  type SavedContainerPlan
} from '../containerPlanHelpers.ts';
import type { ExtractedShipmentJSON } from '../../types/index.ts';

function makeSavedPlan(overrides: Partial<SavedContainerPlan> = {}): SavedContainerPlan {
  return {
    id: 'plan_1',
    title: 'CHW000440 Plan',
    customer: 'ABDUL ZAHIR BASHIR AUTOMOTIVE',
    updatedAt: '2026-12-24T10:00:00.000Z',
    activeContainerId: 'c1',
    palletAllocationMap: { '7444': 'c1', '7445': 'c1' },
    containerCount: 1,
    readyContainerCount: 1,
    totalAllocatedPallets: 2,
    reservedLedgerPalletIds: ['plt-1', 'plt-2'],
    shipmentJson: {
      invoiceNumbers: ['CHW000440'],
      selectedPalletIds: ['plt-1', 'plt-2'],
      pallets: [
        { id: 'plt-1', palletNumber: '7444', invoiceNumber: 'CHW000440', boxCount: 10, netWeightKg: 500, grossWeightKg: 520 },
        { id: 'plt-2', palletNumber: '7445', invoiceNumber: 'CHW000440', boxCount: 10, netWeightKg: 500, grossWeightKg: 520 }
      ]
    } as unknown as ExtractedShipmentJSON,
    ...overrides
  };
}

describe('findSavedPlanOverlapForShipment', () => {
  it('detects overlap when warehouse pallets already exist in a saved Dispatch plan by pallet ID', () => {
    const plan = makeSavedPlan();
    const incoming = {
      invoiceNumbers: ['CHW000440'],
      selectedPalletIds: ['plt-2', 'plt-3'],
      pallets: [
        { id: 'plt-2', palletNumber: '7445', invoiceNumber: 'CHW000440' },
        { id: 'plt-3', palletNumber: '7446', invoiceNumber: 'CHW000440' }
      ]
    } as unknown as ExtractedShipmentJSON;

    const match = findSavedPlanOverlapForShipment(incoming, [plan]);
    expect(match).not.toBeNull();
    expect(match?.plan.id).toBe('plan_1');
    expect(match?.matchedPalletCount).toBe(1);
    expect(match?.matchedPalletNumbers).toContain('7445');
    expect(match?.matchedInvoices).toContain('CHW000440');
  });

  it('does not block a different batch of pallets from the same invoice when none of the selected pallets overlap', () => {
    const plan = makeSavedPlan();
    const incoming = {
      invoiceNumbers: ['CHW000440'],
      selectedPalletIds: ['plt-3', 'plt-4'],
      pallets: [
        { id: 'plt-3', palletNumber: '7446', invoiceNumber: 'CHW000440' },
        { id: 'plt-4', palletNumber: '7447', invoiceNumber: 'CHW000440' }
      ]
    } as unknown as ExtractedShipmentJSON;

    const match = findSavedPlanOverlapForShipment(incoming, [plan]);
    expect(match).toBeNull();
  });

  it('falls back to invoice-level match when pallet IDs and numbers are absent', () => {
    const plan = makeSavedPlan();
    const incoming = {
      invoiceNumbers: ['CHW000440'],
      selectedPalletIds: [],
      pallets: []
    } as unknown as ExtractedShipmentJSON;

    const match = findSavedPlanOverlapForShipment(incoming, [plan]);
    expect(match).not.toBeNull();
    expect(match?.matchedInvoices).toEqual(['CHW000440']);
  });
});
