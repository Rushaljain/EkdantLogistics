import { describe, it, expect } from 'vitest';
import {
  buildCleanPartyBlock,
  normalizeDgPlaceDate,
  formatWeightWithKgs,
  parseCleanShipperBlock
} from '../exportHelpers.ts';
import { generateManifestHtml } from '../htmlManifestExporter.ts';
import type { ExtractedShipmentJSON, FormatSchemaJSON, MappedManifestField } from '../../types/index.ts';

describe('exportHelpers', () => {
  it('deduplicates repeated company names and lines in buildCleanPartyBlock', () => {
    const block = buildCleanPartyBlock(
      'EXIDE INDUSTRIES LIMITED',
      'EXIDE INDUSTRIES LIMITED\nEXIDE HOUSE, 59/E, CHOWRINGHEE ROAD\nKOLKATA - 700 020',
      ['IEC: 0288003519', 'IEC: 0288003519']
    );
    expect(block).toBe(
      'EXIDE INDUSTRIES LIMITED\nEXIDE HOUSE, 59/E, CHOWRINGHEE ROAD\nKOLKATA - 700 020\nIEC: 0288003519'
    );
  });

  it('normalizes Nhava Sheva / JNPT to Mumbai, India in DG Place & Date', () => {
    expect(normalizeDgPlaceDate('Nhava Sheva, India / 23.12.2026')).toBe('Mumbai, India / 23.12.2026');
    expect(normalizeDgPlaceDate('JNPT / 23.12.2026')).toBe('Mumbai, India / 23.12.2026');
    expect(normalizeDgPlaceDate('')).toMatch(/^Mumbai, India \/ \d{2}\.\d{2}\.\d{4}$/);
  });

  it('formats weights with KGS consistently', () => {
    expect(formatWeightWithKgs('23348')).toContain('23,348.00 KGS');
    expect(formatWeightWithKgs('23,348.00 KGS')).toBe('23,348.00 KGS');
    expect(formatWeightWithKgs('', 1848)).toContain('1,848.00 KGS');
  });

  it('splits ON BEHALF OF lines cleanly in parseCleanShipperBlock', () => {
    const parsed = parseCleanShipperBlock(
      'EXIDE INDUSTRIES LIMITED\nEXIDE HOUSE\n59/E CHOWRINGHEE ROAD\nKOLKATA\nON BEHALF OF EXIDE',
      'EXIDE INDUSTRIES LIMITED'
    );
    expect(parsed.name).toBe('EXIDE INDUSTRIES LIMITED');
    expect(parsed.addr1).toBe('EXIDE HOUSE');
    expect(parsed.onBehalfText).toBe('ON BEHALF OF EXIDE');
  });
});

describe('generateManifestHtml (DG & BL)', () => {
  const baseShipment = {
    customInvoiceNo: 'CHW000440',
    invoiceNumbers: ['CHW000440'],
    bookingNumber: 'AMC2679110',
    shipperName: 'EXIDE INDUSTRIES LIMITED',
    consigneeName: 'ABDUL ZAHIR BASHIR AUTOMOTIVE',
    portOfLoading: 'Nhava Sheva, INDIA',
    portOfDischarge: 'KHOR AL FAKKAN PORT, UAE',
    finalDestination: 'SAJAA, UAE',
    productDescription: 'LEAD ACID STORAGE BATTERIES',
    unNumber: '2627',
    imoClass: '8',
    packingGroup: 'III',
    totalPallets: 4,
    totalBoxes: 481,
    grossWeightKg: 23738,
    netWeightKg: 23348,
    tareWeightKg: 2150,
    pallets: Array.from({ length: 13 }, (_, idx) => ({
      palletNumber: `74${idx + 1}`,
      modelCode: 'EFB-L3-DIN66L',
      brand: 'BLACK PANTHER EFB',
      boxCount: 37,
      netWeightKg: 1796,
      grossWeightKg: 1826
    })),
    shippingBillEntries: [
      { number: '9848576', date: '22/12/2026' },
      { number: '9848978', date: '22/12/2026' }
    ]
  } as unknown as ExtractedShipmentJSON;

  it('generates DG HTML with UN 2794, live 13 pallets, and MR. AMIT PAL declarant', () => {
    const format = { id: 'fmt_dg', name: 'DG Standard', documentType: 'DG' } as unknown as FormatSchemaJSON;
    const fields: MappedManifestField[] = [];
    const html = generateManifestHtml(baseShipment, format, fields);
    expect(html).toContain('MULTIMODAL DANGEROUS GOODS DECLARATION');
    expect(html).toContain('2794');
    expect(html).not.toContain('2627');
    expect(html).toContain('13 PALLETS');
    expect(html).toContain('MR. AMIT PAL');
  });

  it('generates BL HTML with worded pallet count and all shipping bills', () => {
    const format = { id: 'fmt_bl', name: 'BL Standard', documentType: 'BL' } as unknown as FormatSchemaJSON;
    const fields: MappedManifestField[] = [];
    const html = generateManifestHtml(baseShipment, format, fields);
    expect(html).toContain('BILL OF LADING');
    expect(html).toContain('TOTAL 13 PALLETS');
    expect(html).toContain('(TOTAL THIRTEEN PALLETS ONLY)');
    expect(html).toContain('SB.NO. 9848576 DT.22/12/2026');
    expect(html).toContain('SB.NO. 9848978 DT.22/12/2026');
  });
});
