import { describe, it, expect } from 'vitest';
import {
  parseShippingBillPairs,
  serializeShippingBillPairs,
  formatPairedShippingBillsForDoc,
  buildStandardBlCargoDescription
} from '../containerPlanHelpers.ts';
import {
  buildStandardDgCargoDescription,
  sanitizeLegacyDeclarant
} from '../manifestKeywordReference.ts';
import type { ExtractedShipmentJSON } from '../../types/index.ts';

function makeShipmentFixture(overrides: Partial<ExtractedShipmentJSON> = {}): ExtractedShipmentJSON {
  return {
    customInvoiceNo: 'CHW000440',
    invoiceDate: '22/12/2026',
    shipperName: 'EXIDE INDUSTRIES LIMITED',
    consigneeName: 'ABDUL ZAHIR BASHIR AUTOMOTIVE',
    notifyParty: 'ABDUL ZAHIR BASHIR AUTOMOTIVE',
    portOfLoading: 'Nhava Sheva, INDIA',
    portOfDischarge: 'KHOR AL FAKKAN PORT, UAE',
    finalDestination: 'SAJAA, UAE',
    productDescription: 'LEAD ACID STORAGE BATTERIES',
    totalPallets: 13,
    totalBoxes: 481,
    totalNetWeightKg: 23348,
    totalGrossWeightKg: 23738,
    pallets: Array.from({ length: 13 }, (_, idx) => ({
      palletNumber: `74${idx + 1}`,
      batteryModel: 'EFB-L3-DIN66L',
      brand: 'BLACK PANTHER EFB',
      boxCount: 37,
      netWeightKg: 1796,
      grossWeightKg: 1826
    })),
    ...overrides
  } as ExtractedShipmentJSON;
}

describe('parseShippingBillPairs & formatPairedShippingBillsForDoc', () => {
  it('parses comma-separated SB numbers and paired dates without splitting dates on "/"', () => {
    const pairs = parseShippingBillPairs(
      '9848576, 9848978, 9848699',
      '22/12/2026, 22/12/2026, 22/12/2026'
    );
    expect(pairs).toEqual([
      { number: '9848576', date: '22/12/2026' },
      { number: '9848978', date: '22/12/2026' },
      { number: '9848699', date: '22/12/2026' }
    ]);
  });

  it('strips repeated SB NO. prefixes and extracts inline DT. dates cleanly', () => {
    const pairs = parseShippingBillPairs(
      'SB NO. SB NO.9848576 DT. 22.12.2026, SB.NO. 9848978 DT. 23/12/2026'
    );
    expect(pairs).toEqual([
      { number: '9848576', date: '22.12.2026' },
      { number: '9848978', date: '23/12/2026' }
    ]);
  });

  it('preserves explicit shippingBillEntries over raw comma strings', () => {
    const pairs = parseShippingBillPairs(
      'OLD1',
      '01/01/2026',
      [
        { number: '9848438', date: '22/12/2026' },
        { number: '9848757', date: '22/12/2026' }
      ]
    );
    expect(pairs).toHaveLength(2);
    expect(pairs[0]).toEqual({ number: '9848438', date: '22/12/2026' });
    expect(pairs[1]).toEqual({ number: '9848757', date: '22/12/2026' });
  });

  it('round-trips through serializeShippingBillPairs and formatPairedShippingBillsForDoc', () => {
    const serialized = serializeShippingBillPairs([
      { number: '5622160', date: '16.10.2026' },
      { number: '5622161', date: '17.10.2026' }
    ]);
    expect(serialized.shippingBillNumbers).toBe('5622160, 5622161');
    expect(serialized.shippingBillDate).toBe('16.10.2026, 17.10.2026');
    expect(
      formatPairedShippingBillsForDoc(
        serialized.shippingBillNumbers,
        serialized.shippingBillDate,
        serialized.shippingBillEntries
      )
    ).toBe('5622160 DT. 16.10.2026, 5622161 DT. 17.10.2026');
  });

  it('filters bare date tokens out of Shipping Bill numbers and strips empty date commas', () => {
    const pairs = parseShippingBillPairs(
      '9401595, 9395071, 08/12/2026, 08/12/2026',
      '24.12.2026, , , 08/12/2026, , ,'
    );
    expect(pairs).toEqual([
      { number: '9401595', date: '24.12.2026' },
      { number: '9395071', date: '08/12/2026' }
    ]);
    const serialized = serializeShippingBillPairs(pairs);
    expect(serialized.shippingBillNumbers).toBe('9401595, 9395071');
    expect(serialized.shippingBillDate).toBe('24.12.2026, 08/12/2026');
  });
});

describe('DG & BL cargo description exports', () => {
  it('forces UN 2794 instead of legacy 2627 for battery cargo and uses live pallet count', () => {
    const shipment = makeShipmentFixture({
      unNumber: '2627',
      totalPallets: 4, // stale header count — must prefer live pallets.length (13)
      emergencyContactName: 'MR. SUJOY EXPORT MANAGER',
      emergencyContactPhone: '9830000000',
      unPackingCode: '4G/Z 30/S/**IND/K/19700007'
    });
    const dgDesc = buildStandardDgCargoDescription(shipment);

    expect(dgDesc).toContain('UN NO: 2794');
    expect(dgDesc).not.toContain('2627');
    expect(dgDesc).toContain('OUTER: 13 PALLETS');
    expect(dgDesc).toContain('EMERGENCY CONTACT NO. & NAME: MR. AMIT PAL');
    expect(dgDesc).toContain('MOB :9051157489');
    expect(dgDesc).not.toMatch(/SUJOY/i);
    expect(dgDesc).toContain('4G/Z 30/S/**IND/K/19700134');
  });

  it('sanitizes legacy SUJOY references to MR. AMIT PAL', () => {
    expect(sanitizeLegacyDeclarant('MR. SUJOY EXPORT MANAGER', 'MR. AMIT PAL')).toBe('MR. AMIT PAL');
    expect(sanitizeLegacyDeclarant('', 'MR. AMIT PAL')).toBe('MR. AMIT PAL');
  });

  it('builds BL description with worded pallet total, H.S. code, UN 2794, and all SBs', () => {
    const shipment = makeShipmentFixture({
      containers: [
        { id: 'c1', containerNumber: 'DFSU2214854', sealNumber: 'J1101283' } as any,
        { id: 'c2', containerNumber: 'MSCU1234567', sealNumber: 'S998877' } as any
      ],
      shippingBillEntries: [
        { number: '9848576', date: '22/12/2026' },
        { number: '9848978', date: '22/12/2026' },
        { number: '9848699', date: '22/12/2026' }
      ],
      freightTerms: 'PREPAID'
    });
    const blDesc = buildStandardBlCargoDescription(shipment);

    expect(blDesc).toContain("2 X 20' FCL SAID TO CONTAIN");
    expect(blDesc).toContain('TOTAL 13 PALLETS');
    expect(blDesc).toContain('(TOTAL THIRTEEN PALLETS ONLY)');
    expect(blDesc).toContain('BRAND: BLACK PANTHER EFB');
    expect(blDesc).toContain('H.S. CODE NO. 85071000');
    expect(blDesc).toContain('SB.NO. 9848576 DT.22/12/2026');
    expect(blDesc).toContain('SB.NO. 9848978 DT.22/12/2026');
    expect(blDesc).toContain('SB.NO. 9848699 DT.22/12/2026');
    expect(blDesc).toContain('UN NO. 2794');
    expect(blDesc).toContain('FREIGHT PREPAID');
    expect(blDesc).toContain('14 DAYS FREE TIME DETENTION AT DESTINATION');
  });
});
