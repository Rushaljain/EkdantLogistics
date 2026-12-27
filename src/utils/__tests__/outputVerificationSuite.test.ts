import { describe, it, expect, beforeEach, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import JSZip from 'jszip';
import PizZip from 'pizzip';
import Docxtemplater from 'docxtemplater';
import ExcelJS from 'exceljs';
import * as XLSX from 'xlsx';

const capturedWorkbooks: Array<{ wb: XLSX.WorkBook; fileName: string }> = [];
vi.mock('xlsx', async (importOriginal) => {
  const actual = await importOriginal<typeof import('xlsx')>();
  return {
    ...actual,
    writeFile: (wb: XLSX.WorkBook, fileName: string) => {
      capturedWorkbooks.push({ wb, fileName });
    }
  };
});

import { DG_TEMPLATE_LIST, type DgTemplateId } from '../dgTemplates.ts';
import { DEFAULT_BL_FORMAT, STANDARD_DG_FORMATS } from '../formatParser.ts';
import { buildMappedManifest } from '../manifestMatcher.ts';
import { generateManifestHtml } from '../htmlManifestExporter.ts';
import { buildDispatchVaultGroups } from '../documentVault.ts';
import { exportCFSMasterReportXlsx, exportCFSStockReportXlsx, exportCFSMovementLogsXlsx } from '../inventoryExcelExporters.ts';
import { buildCfsRentReports, exportCfsRentsExcel } from '../cfsRentCalculator.ts';
import { DISPATCHED_CONTAINERS_KEY, type DispatchedContainerRecord } from '../dispatchedContainersStore.ts';
import { CFS_LEDGER_STORAGE_KEY, CFS_MOVEMENT_LOGS_STORAGE_KEY, LEGACY_CFS_MOVEMENT_LOGS_KEY, savePersistedMovementLogs } from '../inventoryStore.ts';
import { sanitizeLegacyUnNumber } from '../manifestKeywordReference.ts';
import { COMPANY_DEFAULTS } from '../../config/companyDefaults.ts';
import type {
  CFSLedgerEntry,
  ExtractedShipmentJSON,
  FormatSchemaJSON,
  InventoryMovementRecord,
  VaultDocumentRecord
} from '../../types/index.ts';

// Minimal in-memory localStorage for Node Vitest environment
function installLocalStorageMock() {
  const store = new Map<string, string>();
  const mock = {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => {
      store.set(k, String(v));
    },
    removeItem: (k: string) => {
      store.delete(k);
    },
    clear: () => {
      store.clear();
    }
  };
  vi.stubGlobal('window', {
    localStorage: mock,
    sessionStorage: mock,
    dispatchEvent: () => true,
    addEventListener: () => {},
    removeEventListener: () => {}
  });
  vi.stubGlobal('localStorage', mock);
  return mock;
}

function buildDirtyTestShipment(): ExtractedShipmentJSON {
  return {
    customInvoiceNo: 'CHW000440',
    invoiceNumbers: ['CHW000440', 'CHW000441'],
    bookingNumber: 'AMC2679110',
    shipperName: 'EXIDE INDUSTRIES LIMITED',
    shipperAddress: 'EXIDE HOUSE, 59/E CHOWRINGHEE ROAD, KOLKATA - 700 020, INDIA',
    shipperIec: '0288003519',
    shipperGstin: '19AAACE6641E1Z5',
    consigneeName: 'ABDUL ZAHIR BASHIR AUTOMOTIVE',
    consigneeAddress: 'SAJAA INDUSTRIAL AREA, SHARJAH, UAE',
    notifyPartyName: 'SAME AS CONSIGNEE',
    notifyPartyAddress: '',
    portOfLoading: 'Nhava Sheva / JNPT, INDIA',
    portOfDischarge: 'KHOR AL FAKKAN PORT, UAE',
    finalDestination: 'SAJAA, UAE',
    vesselName: 'MSC LAUREN',
    voyageNumber: 'VY104W',
    carrierName: 'MSC',
    containerNumber: 'BMOU1076131',
    sealNumber: '027475',
    containerType: '20GP',
    productDescription: 'LEAD ACID STORAGE BATTERIES',
    properShippingName: 'BATTERIES, WET, FILLED WITH ACID',
    unNumber: '2627', // Intentionally stale legacy leak
    unPackingCode: '4G/Z 30/S/**/IND/K/19700007', // Intentionally stale legacy leak
    imoClass: '8',
    packingGroup: 'III',
    emsNumber: 'F-A, S-B',
    dgDeclarantName: 'SUJOY DASGUPTA', // Intentionally stale legacy leak
    emergencyContactPhone: '9830012345', // Intentionally stale legacy leak
    dgDeclarationPlaceAndDate: 'Nhava Sheva, India / 23.12.2026',
    shippingMarks: 'AZB / UAE\nTotal 13 pallets\n7143 - 7155\n7143 TO 7155', // Intentionally repeated range + clean mark header
    hsnCode: '85071000',
    totalPallets: 4, // Intentionally stale (should use live 13 pallets)
    totalBoxes: 481,
    grossWeightKg: 23738,
    netWeightKg: 23348,
    tareWeightKg: 2150,
    pallets: Array.from({ length: 13 }, (_, idx) => ({
      palletNumber: `${7143 + idx}`,
      modelCode: 'EFB-L3-DIN66L',
      brand: 'BLACK PANTHER EFB',
      boxCount: 37,
      netWeightKg: 1796,
      grossWeightKg: 1826,
      invoiceNumber: idx < 7 ? 'CHW000440' : 'CHW000441'
    })),
    containers: [
      {
        id: 'c1',
        label: 'Container 1',
        containerNumber: 'BMOU1076131',
        sealNumber: '027475',
        containerType: '20GP',
        tareWeightKg: 2150,
        bookingNumber: 'AMC2679110',
        shippingBillEntries: [{ number: '9848576', date: '22/12/2026', invoiceNo: 'CHW000440' }],
        palletIndices: [0, 1, 2, 3, 4, 5, 6]
      },
      {
        id: 'c2',
        label: 'Container 2',
        containerNumber: 'GTLU2219953',
        sealNumber: '027476',
        containerType: '20GP',
        tareWeightKg: 2150,
        bookingNumber: 'AMC2679110',
        shippingBillEntries: [{ number: '9848978', date: '22/12/2026', invoiceNo: 'CHW000441' }],
        palletIndices: [7, 8, 9, 10, 11, 12]
      }
    ],
    shippingBillEntries: [
      { number: '9848576', date: '22/12/2026', invoiceNo: 'CHW000440' },
      { number: '9848978', date: '22/12/2026', invoiceNo: 'CHW000441' }
    ],
    shippingBillNumbers: '9848576, 9848978',
    shippingBillDate: '22/12/2026, 22/12/2026'
  } as unknown as ExtractedShipmentJSON;
}

describe('Output Verification Suite — All 8 DG Templates & BL HTML', () => {
  beforeEach(() => {
    installLocalStorageMock();
  });

  const stdDgFormats = STANDARD_DG_FORMATS;
  const dirtyShipment = buildDirtyTestShipment();

  for (const def of DG_TEMPLATE_LIST) {
    it(`DG HTML [${def.id}]: zero legacy leaks, live 13 pallets, UN 2794, Amit Pal, Mumbai, India`, () => {
      const schema =
        stdDgFormats.find((f) => f.formatId === def.id) ||
        ({
          formatId: def.id,
          formatName: def.name,
          documentType: 'DG',
          sourceFileName: def.referenceDocName,
          createdAt: '2026-01-01T00:00:00.000Z',
          fields: []
        } as FormatSchemaJSON);

      const mapped = buildMappedManifest(dirtyShipment, schema);
      const html = generateManifestHtml(dirtyShipment, schema, mapped);

      expect(html.length).toBeGreaterThan(500);
      expect(html).not.toMatch(/\b2627\b/);
      expect(html.toUpperCase()).not.toContain('SUJOY');
      expect(html).not.toContain('9830012345');
      expect(html).not.toContain('19700007');
      expect(html.toUpperCase()).not.toContain('AUTO CENTRAL');
      expect(html).toContain(COMPANY_DEFAULTS.emergencyContactPhone);
      expect(html).toContain('2794');
      expect(html).toContain('13 PALLETS');
      expect(html).toContain('Mumbai, India');
      expect(html.toUpperCase()).toContain('AMIT PAL');
    });
  }

  it('BL HTML: worded pallet total, H.S. code, all paired SBs, zero AUTO CENTRAL, no repeated pallet ranges', () => {
    const mapped = buildMappedManifest(dirtyShipment, DEFAULT_BL_FORMAT);
    const html = generateManifestHtml(dirtyShipment, DEFAULT_BL_FORMAT, mapped);

    expect(html.toUpperCase()).toContain('BILL OF LADING');
    expect(html.toUpperCase()).not.toContain('AUTO CENTRAL');
    expect(html).toContain('85071000');
    expect(html).toContain('UN NO. 2794');
    expect(html).not.toMatch(/\b2627\b/);
    expect(html).toContain('TOTAL 13 PALLETS');
    expect(html).toContain('(TOTAL THIRTEEN PALLETS ONLY)');
    expect(html).toContain('9848576');
    expect(html).toContain('9848978');
    expect(html).toContain('BMOU1076131');
    expect(html).toContain('GTLU2219953');
    // Ensure pallet range isn't duplicated as both "7143 - 7155" and "7143 TO 7155"
    const rangeMatches = html.match(/7143\s*(?:-|TO)\s*7155/gi) || [];
    expect(rangeMatches.length).toBeLessThanOrEqual(2);
    expect(html).not.toContain('7143 TO 7155');
  });
});

describe('Output Verification Suite — Binary Templates (public/templates/) XML & Tag Audit', () => {
  const templatesDir = path.resolve(process.cwd(), 'public', 'templates');

  const dgDocxIds: DgTemplateId[] = [
    'COMMON_DG',
    'DIAMOND_MARITIME_DG',
    'MSC_LINE_DG',
    'NOMINATION_DG',
    'ONE_LINE_DG',
    'VSTAR_DG'
  ];

  const baseRenderData: Record<string, any> = {
    shipper: 'EXIDE INDUSTRIES LIMITED\nEXIDE HOUSE, KOLKATA',
    shipperName: 'EXIDE INDUSTRIES LIMITED',
    shipperAddress: 'EXIDE HOUSE, 59/E CHOWRINGHEE ROAD, KOLKATA',
    shipperAddressLine1: 'EXIDE HOUSE,',
    shipperAddressLine2: '59/E CHOWRINGHEE ROAD,',
    shipperAddressLine3: 'KOLKATA - 700 020, INDIA',
    consignee: 'ABDUL ZAHIR BASHIR AUTOMOTIVE\nSHARJAH, UAE',
    consigneeName: 'ABDUL ZAHIR BASHIR AUTOMOTIVE',
    consigneeAddress: 'SHARJAH, UAE',
    consigneeAddressLine1: 'SAJAA INDUSTRIAL AREA,',
    consigneeAddressLine2: 'SHARJAH,',
    consigneeAddressLine3: 'UAE',
    notifyParty: 'SAME AS CONSIGNEE',
    notifyPartyName: 'SAME AS CONSIGNEE',
    notifyPartyAddress: '',
    additionalHandling: '',
    bookingNo: 'AMC2679110',
    pageInfo: '1 OF 1',
    shipperRef: '',
    forwarderRef: '',
    carrierName: 'MSC',
    vesselVoyage: 'MSC LAUREN / VY104W',
    placeOfReceipt: 'Nhava Sheva',
    portOfLoading: 'Nhava Sheva, INDIA',
    portOfDischarge: 'KHOR AL FAKKAN PORT, UAE',
    portOfDelivery: 'SAJAA, UAE',
    destination: 'SAJAA, UAE',
    emergencyContact: COMPANY_DEFAULTS.emergencyContactPhone,
    cargoDescriptionBlock: 'UN 2794 BATTERIES, WET, FILLED WITH ACID',
    box14CargoBlock: 'UN 2794 BATTERIES, WET, FILLED WITH ACID',
    cargoDescription: '13 PALLETS LEAD ACID STORAGE BATTERIES',
    marksAndNumbers: 'AZB / UAE\n7143 - 7155',
    grossMass: '23,738.00 KGS',
    netMass: '23,348.00 KGS',
    grossWeightKgs: '23738.00 KGS',
    netWeightKgs: '23348.00 KGS',
    totalContainersPackages: '2 X 20GP / 13 PALLETS',
    movement: 'FCL / FCL',
    freight: 'FREIGHT PREPAID',
    cube: '',
    totalCube: '',
    unPackingCode: COMPANY_DEFAULTS.unPackingCode,
    unCode: '2794',
    containerNo: 'BMOU1076131',
    sealNo: '027475',
    containerType: '20GP',
    tareMass: '2,150 KGS',
    totalGrossVgm: '25,888 KGS',
    packerCompany: 'EXIDE INDUSTRIES LIMITED',
    shipperCompany: 'EXIDE INDUSTRIES LIMITED',
    declarantName: COMPANY_DEFAULTS.declarantName,
    shipperDeclarantName: COMPANY_DEFAULTS.declarantName,
    placeAndDate: 'Mumbai, India / 26.12.2026',
    shipperPlaceAndDate: 'Mumbai, India / 26.12.2026',
    haulierName: '',
    vehicleRegNo: '',
    unNumber: '2794',
    properShippingName: 'BATTERIES, WET, FILLED WITH ACID',
    technicalName: 'LEAD ACID STORAGE BATTERIES',
    hazardClass: '8',
    subsidiaryRisk: 'NA',
    packingGroup: 'III',
    emsNo: 'F-A, S-B',
    flashPoint: 'NA',
    marinePollutant: 'NA',
    segregationGroup: 'SGG1',
    outerPackages: '13 PALLETS',
    innerPackages: '481 BOXES',
    containers: [
      { containerNo: 'BMOU1076131', sealNo: '027475', pallets: '7 PALLETS', grossWeight: '12782.00', netWeight: '12572.00' },
      { containerNo: 'GTLU2219953', sealNo: '027476', pallets: '6 PALLETS', grossWeight: '10956.00', netWeight: '10776.00' }
    ],
    isMulti: true,
    containerCount: 2,
    totalPallets: '13 PALLETS',
    totalGross: '23738.00',
    totalNet: '23348.00'
  };

  for (const id of dgDocxIds) {
    it(`DG DOCX template [${id}.docx]: clean XML, zero legacy leaks, renders with 0 leftover tags`, async () => {
      const buf = fs.readFileSync(path.join(templatesDir, 'dg', `${id}.docx`));
      const pzip = new PizZip(buf);
      const doc = new Docxtemplater(pzip, {
        paragraphLoop: true,
        linebreaks: true,
        nullGetter: () => '',
        delimiters: { start: '{{', end: '}}' }
      });
      doc.render(baseRenderData);
      const outBuf = doc.getZip().generate({ type: 'nodebuffer' });
      const outZip = await JSZip.loadAsync(outBuf);
      const docXml = (await outZip.file('word/document.xml')?.async('string')) || '';
      const plain = docXml.replace(/<[^>]+>/g, '');

      expect(plain).not.toMatch(/\{\{[^}]+\}\}/);
      expect(plain).not.toContain('2627');
      expect(plain.toUpperCase()).not.toContain('SUJOY');
      expect(plain).not.toContain('9830');
      expect(plain).not.toContain('19700007');
      expect(plain.toUpperCase()).not.toContain('AUTO CENTRAL');
      expect(plain).toContain('2794');
      expect(plain).toContain('3 Page of Page');
      if (id !== 'MSC_LINE_DG' && id !== 'ONE_LINE_DG') {
        expect(plain).toContain('1 OF 1');
      }
    });
  }

  it('BL DOCX template [BL_DRAFT.docx]: clean XML, renders multi-container loop with 0 leftover tags', async () => {
    const buf = fs.readFileSync(path.join(templatesDir, 'bl', 'BL_DRAFT.docx'));
    const pzip = new PizZip(buf);
    const doc = new Docxtemplater(pzip, {
      paragraphLoop: true,
      linebreaks: true,
      nullGetter: () => '',
      delimiters: { start: '{{', end: '}}' }
    });
    doc.render(baseRenderData);
    const outBuf = doc.getZip().generate({ type: 'nodebuffer' });
    const outZip = await JSZip.loadAsync(outBuf);
    const docXml = (await outZip.file('word/document.xml')?.async('string')) || '';
    const plain = docXml.replace(/<[^>]+>/g, '');

    expect(plain).not.toMatch(/\{\{[^}]+\}\}/);
    expect(plain).toContain('BMOU1076131');
    expect(plain).toContain('GTLU2219953');
    expect(plain.toUpperCase()).not.toContain('AUTO CENTRAL');
  });

  for (const excelFile of ['CMA_CGM_DG.xlsx', 'KMTC_DG.xlsx']) {
    it(`DG XLSX template [${excelFile}]: every {{tag}} exists in exporter tag dictionary & zero legacy leaks`, async () => {
      const buf = fs.readFileSync(path.join(templatesDir, 'dg', excelFile));
      const zip = await JSZip.loadAsync(buf);
      const xmlNames = Object.keys(zip.files).filter((k) => k.endsWith('.xml'));
      let combined = '';
      for (const xf of xmlNames) {
        combined += '\n' + (await zip.files[xf].async('string'));
      }
      const stripped = combined.replace(/<[^>]+>/g, '');
      expect(stripped).not.toContain('2627');
      expect(stripped.toUpperCase()).not.toContain('SUJOY');
      expect(stripped).not.toContain('9830');
      expect(stripped).not.toContain('19700007');
      expect(stripped.toUpperCase()).not.toContain('AUTO CENTRAL');

      const tags = Array.from(new Set(stripped.match(/\{\{([^}]+)\}\}/g) || [])).map((t) =>
        t.slice(2, -2).trim()
      );
      expect(tags.length).toBeGreaterThan(10);
      const missingKeys = tags.filter((k) => !(k in baseRenderData));
      expect(missingKeys).toEqual([]);
    });
  }
});

describe('Output Verification Suite — Document Vault By-Dispatch Grouping', () => {
  beforeEach(() => {
    installLocalStorageMock();
  });

  it('groups multi-container dispatches accurately, resolves legacy LOADING_SHEET under CLP, and separates pending invoices', () => {
    const dispatchedRecords: DispatchedContainerRecord[] = [
      {
        id: 'disp-1',
        containerNumber: 'BMOU1076131',
        sealNumber: '027475',
        tareWeightKg: 2150,
        carrierName: 'MSC',
        vesselName: 'MSC LAUREN',
        voyageNumber: '104W',
        bookingNumber: 'BKG1',
        shippingBillNumbers: '9848576',
        shippingBillDate: '22/12/2026',
        shippingBillEntries: [{ number: '9848576', date: '22/12/2026', invoiceNo: 'CHW000437' }],
        stuffingDate: '23/12/2026',
        portGateInDate: '23/12/2026',
        dispatchedAt: '2026-12-23T10:00:00.000Z',
        updatedAt: '2026-12-23T10:00:00.000Z',
        consigneeName: 'EINT AUTOMOTIVE LLC',
        invoiceNumbers: ['CHW000437'],
        sourceLedgerIds: ['l1'],
        pallets: [],
        palletCount: 10,
        totalUnits: 800,
        totalGrossKg: 18000,
        totalNetKg: 17500,
        shipmentSnapshot: { portOfDischarge: 'SOHAR PORT, OMAN' } as any
      },
      {
        id: 'disp-2',
        containerNumber: 'GTLU2219953',
        sealNumber: '027476',
        tareWeightKg: 2150,
        carrierName: 'MSC',
        vesselName: 'MSC LAUREN',
        voyageNumber: '104W',
        bookingNumber: 'BKG1',
        shippingBillNumbers: '9848978',
        shippingBillDate: '22/12/2026',
        shippingBillEntries: [{ number: '9848978', date: '22/12/2026', invoiceNo: 'CHW000436' }],
        stuffingDate: '23/12/2026',
        portGateInDate: '23/12/2026',
        dispatchedAt: '2026-12-23T10:30:00.000Z',
        updatedAt: '2026-12-23T10:30:00.000Z',
        consigneeName: 'EINT AUTOMOTIVE LLC',
        invoiceNumbers: ['CHW000436'],
        sourceLedgerIds: ['l2'],
        pallets: [],
        palletCount: 9,
        totalUnits: 620,
        totalGrossKg: 16000,
        totalNetKg: 15500,
        shipmentSnapshot: { portOfDischarge: 'SOHAR PORT, OMAN' } as any
      }
    ];
    localStorage.setItem(DISPATCHED_CONTAINERS_KEY, JSON.stringify(dispatchedRecords));

    const entries: CFSLedgerEntry[] = [
      {
        id: 'l1',
        customInvoiceNo: 'CHW000437',
        customer: 'EINT AUTOMOTIVE LLC',
        pod: 'SOHAR PORT, OMAN',
        actualStuffedPallets: 10,
        containerNo: 'BMOU1076131',
        pallets: [{ id: 'p1', palletNumber: '1', status: 'STUFFED_DISPATCHED', containerNo: 'BMOU1076131' }]
      } as any,
      {
        id: 'l2',
        customInvoiceNo: 'CHW000436',
        customer: 'EINT AUTOMOTIVE LLC',
        pod: 'SOHAR PORT, OMAN',
        actualStuffedPallets: 9,
        containerNo: 'GTLU2219953',
        pallets: [{ id: 'p2', palletNumber: '2', status: 'STUFFED_DISPATCHED', containerNo: 'GTLU2219953' }]
      } as any,
      {
        id: 'l3',
        customInvoiceNo: 'CHW000999',
        customer: 'PENDING BUYER',
        pod: 'JEBEL ALI',
        actualStuffedPallets: 0,
        pallets: []
      } as any
    ];
    localStorage.setItem(CFS_LEDGER_STORAGE_KEY, JSON.stringify(entries));

    const now = '2026-12-23T12:00:00.000Z';
    const vaultDocs: VaultDocumentRecord[] = [
      { id: 'd1', slot: 'CARTING_INVOICE', invoiceNo: 'CHW000437', linkedInvoiceNos: [], updatedAt: now } as any,
      { id: 'd2', slot: 'PACKING_LIST', invoiceNo: 'CHW000437', linkedInvoiceNos: [], updatedAt: now } as any,
      { id: 'd3', slot: 'SHIPPING_BILL', invoiceNo: 'CHW000437', linkedInvoiceNos: [], updatedAt: now } as any,
      { id: 'd4', slot: 'SHIPPING_BILL', invoiceNo: 'CHW000436', linkedInvoiceNos: [], updatedAt: now } as any,
      { id: 'd5', slot: 'BILL_OF_LADING', invoiceNo: 'CHW000437', linkedInvoiceNos: ['CHW000436'], containerNo: 'BMOU1076131', updatedAt: now } as any,
      { id: 'd6', slot: 'LOADING_SHEET', invoiceNo: 'CHW000437', linkedInvoiceNos: [], containerNo: 'BMOU1076131', updatedAt: now } as any,
      { id: 'd7', slot: 'DG_DECLARATION', invoiceNo: 'CHW000436', linkedInvoiceNos: [], containerNo: 'GTLU2219953', updatedAt: now } as any
    ];

    const bundle = buildDispatchVaultGroups(entries, vaultDocs);
    expect(bundle.dispatches).toHaveLength(1);
    expect(bundle.pendingInvoices).toHaveLength(1);
    expect(bundle.pendingInvoices[0].customInvoiceNo).toBe('CHW000999');

    const disp = bundle.dispatches[0];
    expect(disp.containers).toHaveLength(2);
    expect(disp.containers).toContain('BMOU1076131');
    expect(disp.containers).toContain('GTLU2219953');
    expect(disp.invoiceNumbers).toHaveLength(2);
    expect(disp.invoiceNumbers).toContain('CHW000437');
    expect(disp.invoiceNumbers).toContain('CHW000436');
    expect(disp.shippingBills).toHaveLength(2);
    expect(disp.sbDocs).toHaveLength(2);
    expect(disp.blDoc?.id).toBe('d5');
    // Legacy LOADING_SHEET must resolve cleanly under merged CLP slot
    expect(disp.containerDocs['BMOU1076131'].CLP?.id).toBe('d6');
    expect(disp.containerDocs['GTLU2219953'].DG_DECLARATION?.id).toBe('d7');
    expect(disp.totalDocsCount).toBe(7);
  });
});

describe('Output Verification Suite — Excel Exporters (Master Report, Stock, Movement, CFS Rents)', () => {
  beforeEach(() => {
    installLocalStorageMock();
  });

  it('exportCFSMasterReportXlsx produces 26 cols with split SB No/Date, clean undispatched rows, merges on all tabs, DONE remark, and 0 un-arrived days', () => {
    const dispatchedRecords: DispatchedContainerRecord[] = [
      {
        id: 'disp-a',
        containerNumber: 'BWLU2105974',
        sealNumber: '138124',
        tareWeightKg: 2150,
        carrierName: 'MSC',
        vesselName: 'V1',
        voyageNumber: '01',
        bookingNumber: 'B1',
        shippingBillNumbers: '9648127, 9223871',
        shippingBillDate: '16/12/2026, 03/12/2026',
        shippingBillEntries: [
          { number: '9648127', date: '16/12/2026', invoiceNo: 'CHW000437' },
          { number: '9223871', date: '03/12/2026', invoiceNo: 'CHW000436' }
        ],
        stuffingDate: '23.12.2026',
        portGateInDate: '23.12.2026',
        dispatchedAt: '2026-12-23T10:00:00.000Z',
        updatedAt: '2026-12-23T10:00:00.000Z',
        consigneeName: 'EINT AUTOMOTIVE LLC',
        invoiceNumbers: ['CHW000437', 'CHW000436'],
        sourceLedgerIds: ['e1', 'e2'],
        pallets: [],
        palletCount: 10,
        totalUnits: 845,
        totalGrossKg: 18000,
        totalNetKg: 17500,
        shipmentSnapshot: {} as any
      }
    ];
    localStorage.setItem(DISPATCHED_CONTAINERS_KEY, JSON.stringify(dispatchedRecords));

    const entries: CFSLedgerEntry[] = [
      {
        id: 'e1',
        customInvoiceNo: 'CHW000437',
        invoiceDate: '24.11.2026',
        customer: 'EINT AUTOMOTIVE LLC',
        pod: 'SOHAR PORT, OMAN',
        invoicedPallets: 10,
        invoicedBatteries: 845,
        actualReceivedPallets: 10,
        actualReceivedBatteries: 845,
        actualStuffedPallets: 10,
        actualStuffedBatteries: 845,
        balancePallets: 0,
        balanceBatteries: 0,
        shortfallPallets: 0,
        shortfallBatteries: 0,
        stuffingDate: '23.12.2026',
        containerNo: 'BWLU2105974',
        sealNo: '138124',
        cartingSlipNo: '9648127, 9223871', // Leaked SB list should be sanitized!
        shippingBillNo: '9648127, 9223871',
        shippingBillDate: '16/12/2026, 03/12/2026',
        daysInCFS: 23,
        remarks: 'Carting In-Progress', // Should become DONE
        pallets: [{ status: 'STUFFED_DISPATCHED', containerNo: 'BWLU2105974', cartingInDate: '26.11.2026' }]
      } as any,
      {
        id: 'e2',
        customInvoiceNo: 'CHW000438',
        invoiceDate: '01-12-2026',
        customer: 'PENDING BUYER',
        pod: 'JEBEL ALI',
        invoicedPallets: 5,
        invoicedBatteries: 300,
        actualReceivedPallets: 0,
        actualReceivedBatteries: 0,
        actualStuffedPallets: 0,
        actualStuffedBatteries: 0,
        balancePallets: 0,
        balanceBatteries: 0,
        stuffingDate: '25.12.2026', // Polluted draft field!
        containerNo: 'DRAFT123456', // Polluted draft field!
        sealNo: 'DRAFTSEAL',        // Polluted draft field!
        shippingBillNo: '9999999',  // Polluted draft field!
        daysInCFS: 18,              // Stale non-zero days for un-arrived!
        remarks: 'Pending',
        pallets: []
      } as any
    ];
    localStorage.setItem(CFS_LEDGER_STORAGE_KEY, JSON.stringify(entries));

    capturedWorkbooks.length = 0;
    exportCFSMasterReportXlsx(entries, 'ALL');
    const capturedWb = capturedWorkbooks[0]?.wb || null;

    expect(capturedWb).not.toBeNull();
    const wb = capturedWb!;
    expect(wb.SheetNames).toContain('MASTER REPORT ALL');
    expect(wb.SheetNames.length).toBeGreaterThanOrEqual(2);

    // Every sheet must have 6 group header merges & 26 columns
    for (const sname of wb.SheetNames) {
      const ws = wb.Sheets[sname];
      expect(ws['!merges']).toHaveLength(6);
      expect(ws['U2']?.v).toBe('Shipping Bill No.');
      expect(ws['V2']?.v).toBe('SB Date');
    }

    const master = wb.Sheets['MASTER REPORT ALL'];
    // Row 3 = CHW000437 (dispatched)
    expect(master['C3']?.v).toBe('24/11/2026');
    expect(master['K3']?.v).toBe(''); // Sanitized cartingSlipNo
    expect(master['R3']?.v).toBe('23/12/2026');
    expect(master['S3']?.v).toBe('BWLU2105974');
    expect(master['T3']?.v).toBe('138124');
    expect(master['U3']?.v).toBe('9648127'); // Per-invoice SB only!
    expect(master['V3']?.v).toBe('16/12/2026');
    expect(master['N3']?.f).toBe('F3-L3');
    expect(master['O3']?.f).toBe('G3-M3');
    expect(master['W3']?.f).toBe('+L3-P3');
    expect(master['X3']?.f).toBe('+M3-Q3');
    expect(master['Z3']?.v).toBe('DONE');

    // Row 4 = CHW000438 (undispatched & un-arrived)
    expect(master['C4']?.v).toBe('01/12/2026');
    expect(master['R4']?.v).toBe('');
    expect(master['S4']?.v).toBe('');
    expect(master['T4']?.v).toBe('');
    expect(master['U4']?.v).toBe('');
    expect(master['V4']?.v).toBe('');
    expect(master['Y4']?.v).toBe(0);
  });

  it('exportCFSStockReportXlsx and exportCFSMovementLogsXlsx run cleanly with clean SB outputs', () => {
    capturedWorkbooks.length = 0;

    const entries: CFSLedgerEntry[] = [
      {
        id: 's1',
        customInvoiceNo: 'CHW000500',
        invoiceDate: '10/12/2026',
        customer: 'TEST CO',
        pod: 'JEBEL ALI',
        invoicedPallets: 4,
        invoicedBatteries: 200,
        actualReceivedPallets: 4,
        actualReceivedBatteries: 200,
        actualStuffedPallets: 4,
        actualStuffedBatteries: 200,
        stuffingDate: '20/12/2026',
        containerNo: 'MSCU1234567',
        sealNo: 'SL01',
        shippingBillNo: '9840943, 08/12/2026, , ,',
        shippingBillDate: '22.12.2026, , ,',
        pallets: [{ status: 'STUFFED_DISPATCHED', containerNo: 'MSCU1234567' }]
      } as any
    ];

    const logs: InventoryMovementRecord[] = [
      {
        id: 'm1',
        timestamp: '2026-12-20T10:00:00.000Z',
        action: 'DISPATCH',
        customInvoiceNo: 'CHW000500',
        customer: 'TEST CO',
        palletsCount: 4,
        batteriesCount: 200,
        containerNo: 'MSCU1234567',
        sealNo: 'SL01',
        shippingBillNo: '9840943, 08/12/2026, , ,',
        shippingBillDate: '22.12.2026',
        operator: 'Deepali'
      } as any
    ];

    exportCFSStockReportXlsx(entries, 'ALL');
    exportCFSMovementLogsXlsx(logs);

    const stockWb = capturedWorkbooks.find((x) => x.fileName.toUpperCase().includes('STOCK'))?.wb || null;
    const moveWb = capturedWorkbooks.find((x) => !x.fileName.toUpperCase().includes('STOCK'))?.wb || null;

    expect(stockWb).not.toBeNull();
    expect(moveWb).not.toBeNull();
    const moveSheet = moveWb!.Sheets[moveWb!.SheetNames[0]];
    const moveJson = XLSX.utils.sheet_to_json(moveSheet) as Array<Record<string, any>>;
    expect(moveJson.length).toBe(1);
    const joined = JSON.stringify(moveJson[0]);
    expect(joined).toContain('9840943');
    expect(joined).not.toContain(', ,');
  });

  it('exportCfsRentsExcel builds valid 12-col ExcelJS workbook with borders, #,##0.00, and live formulas', async () => {
    const entries: CFSLedgerEntry[] = [
      {
        id: 'r1',
        customInvoiceNo: 'CHW000326',
        customer: 'ABDUL ZAHIR BASHIR AUTOMOTIVE',
        pod: 'KHOR AL FAKKAN PORT, UAE',
        cartingInDate: '29/10/2026',
        stuffingDate: '23/12/2026',
        containerNo: 'BMOU1076131',
        invoicedPallets: 7,
        actualReceivedPallets: 7,
        actualStuffedPallets: 7,
        pallets: Array.from({ length: 7 }, (_, i) => ({
          id: `p${i}`,
          palletNo: `${7095 + i}`,
          status: 'STUFFED_DISPATCHED',
          cartingInDate: '29/10/2026',
          containerNo: 'BMOU1076131'
        }))
      } as any
    ];

    const reports = buildCfsRentReports(entries, { mode: 'dispatch' });
    expect(reports.length).toBeGreaterThan(0);

    let capturedBlob: Blob | null = null;
    const origCreateObjectURL = URL.createObjectURL;
    const origRevokeObjectURL = URL.revokeObjectURL;
    (URL as any).createObjectURL = (b: Blob) => {
      capturedBlob = b;
      return 'blob:mock';
    };
    (URL as any).revokeObjectURL = () => {};
    vi.stubGlobal('document', {
      createElement: () => ({ href: '', download: '', click: () => {} }),
      body: { appendChild: () => {}, removeChild: () => {} }
    });

    await exportCfsRentsExcel(reports, 'ALL', 'TestDispatch');

    URL.createObjectURL = origCreateObjectURL;
    URL.revokeObjectURL = origRevokeObjectURL;

    expect(capturedBlob).not.toBeNull();
    const buf = await capturedBlob!.arrayBuffer();
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(buf);
    const ws = wb.worksheets[0];
    expect(ws).toBeDefined();

    // Row 1 banner merged A1:J1, Row 2 client merged A2:L2, Row 3 headers, Row 4 data, Row 5 totals
    expect(String(ws.getCell('A1').value)).toContain('MIS REPORT-CFS RENT & CARTING CHARGES');
    expect(String(ws.getCell('A3').value)).toBe('Invoice No.');
    expect(String(ws.getCell('L3').value)).toBe('CONTAINER NO');
    expect(ws.getCell('F4').value).toEqual({ formula: 'MAX(0,E4-7)' });
    expect(ws.getCell('I4').value).toEqual({ formula: 'B4*(MIN(F4,30)*G4+MAX(0,F4-30)*H4)' });
    expect(ws.getCell('J4').value).toEqual({ formula: '300*B4' });
    expect(ws.getCell('K4').value).toEqual({ formula: 'I4+J4' });
    expect(ws.getCell('I4').numFmt).toBe('#,##0.00');
    expect(ws.getCell('J4').numFmt).toBe('#,##0.00');
    expect(ws.getCell('K4').numFmt).toBe('#,##0.00');
    expect(ws.getCell('I4').border?.top?.style).toBe('thin');
    expect(ws.getCell('I5').value).toEqual({ formula: 'SUM(I4:I4)' });
  });
});

describe('Output Verification Suite — Year-1+ Safeguards & DRY Sanitizers', () => {
  beforeEach(() => {
    installLocalStorageMock();
  });

  it('sanitizeLegacyUnNumber normalizes stale 2627 for battery cargo without overriding unrelated non-battery cargo', () => {
    expect(sanitizeLegacyUnNumber('UN 2627', 'BATTERIES, WET, FILLED WITH ACID', 'LEAD ACID')).toBe('2794');
    expect(sanitizeLegacyUnNumber('2627', '', '')).toBe('2794');
    expect(sanitizeLegacyUnNumber('', 'BATTERIES, WET', '')).toBe('2794');
    expect(sanitizeLegacyUnNumber('UN 3480', 'LITHIUM ION BATTERIES', 'LI-ION')).toBe('3480');
    expect(sanitizeLegacyUnNumber('2627', 'NITRITES, INORGANIC, N.O.S.', 'CHEMICAL')).toBe('2627');
  });

  it('savePersistedMovementLogs caps localStorage at 2,000 entries and stops double-writing legacy key', () => {
    const huge = Array.from({ length: 2250 }, (_, i) => ({
      id: `m-${i}`,
      timestamp: '2026-12-27T00:00:00.000Z',
      action: 'INWARD'
    })) as unknown as InventoryMovementRecord[];

    savePersistedMovementLogs(huge);

    const primaryRaw = localStorage.getItem(CFS_MOVEMENT_LOGS_STORAGE_KEY);
    const legacyRaw = localStorage.getItem(LEGACY_CFS_MOVEMENT_LOGS_KEY);
    expect(primaryRaw).not.toBeNull();
    expect(JSON.parse(primaryRaw!)).toHaveLength(2000);
    expect(legacyRaw).toBeNull();
  });
});
