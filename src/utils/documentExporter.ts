// Ekdant Logistics - Multi-Format Output Exporter Engine
// Generates OpenXML Word (.docx) files & re-exports HTML/PDF manifest generators

import JSZip from 'jszip';
import PizZip from 'pizzip';
import Docxtemplater from 'docxtemplater';
import type { ExtractedShipmentJSON, FormatSchemaJSON, MappedManifestField } from '../types/index.ts';
import { groupManifestFieldsBySection, deduplicateMultiLineText, deduplicateTokens } from './manifestMatcher.ts';
import {
  normalizeShippingMarksWithPalletRanges,
  buildStandardDgCargoDescription,
  sanitizeDgCargoOverride,
  sanitizeLegacyDeclarant,
  sanitizeLegacyEmergencyPhone
} from './manifestKeywordReference.ts';
import { buildStandardBlCargoDescription } from './containerPlanHelpers.ts';
import {
  type DgTemplateId,
  DG_TEMPLATE_DEFINITIONS,
  cleanTechnicalName,
  detectRecommendedDgTemplate
} from './dgTemplates.ts';
import { COMPANY_DEFAULTS } from '../config/companyDefaults.ts';
import {
  type ManifestExportOptions,
  buildCleanPartyBlock,
  normalizeDgPlaceDate,
  escapeXml,
  findFieldValue,
  formatWeightWithKgs,
  parseCleanShipperBlock,
  parseCleanConsigneeBlock
} from './exportHelpers.ts';
import { generateManifestHtml } from './htmlManifestExporter.ts';

export { type ManifestExportOptions, generateManifestHtml, downloadManifestHtml, printManifestToPdf } from './htmlManifestExporter.ts';
export async function generatePopulatedDocxBlob(
  shipment: ExtractedShipmentJSON,
  tmplId: DgTemplateId,
  mappedFields?: MappedManifestField[]
): Promise<Blob | null> {
  try {
    const templateFilename = `${tmplId}.docx`;
    const res = await fetch(`/templates/dg/${templateFilename}`);
    if (!res.ok) return null;
    const arrayBuf = await res.arrayBuffer();
    const zip = new PizZip(arrayBuf);
    const doc = new Docxtemplater(zip, {
      paragraphLoop: true,
      linebreaks: true,
      nullGetter: () => '',
      delimiters: { start: '{{', end: '}}' }
    });

    const isDiamond = tmplId === 'DIAMOND_MARITIME_DG';
    const isOneLine = tmplId === 'ONE_LINE_DG';
    const isMscLine = tmplId === 'MSC_LINE_DG';
    const isNomination = tmplId === 'NOMINATION_DG';
    const isVstar = tmplId === 'VSTAR_DG';

    const val = (id: string, fallback: string) => {
      if (mappedFields && mappedFields.length > 0) {
        const match = mappedFields.find((f) => f.fieldId.toLowerCase() === id.toLowerCase());
        if (match && match.value) return match.value;
      }
      return fallback;
    };

    const livePalletCount = shipment.pallets && shipment.pallets.length > 0 ? shipment.pallets.length : 0;
    const liveBoxCount = shipment.pallets && shipment.pallets.length > 0
      ? shipment.pallets.reduce((s, p) => s + (p.boxCount || 0), 0)
      : 0;
    const outerCount = livePalletCount || shipment.totalPallets || shipment.outerPackagingCount || 0;
    const innerCount = liveBoxCount || shipment.totalBoxes || shipment.innerPackageCount || shipment.totalPackages || 0;
    const rawUnCandidate = val('box_15_un_number', val('un_number', shipment.unNumber || '')).trim();
    const rawUnDigits = rawUnCandidate.replace(/\D/g, '');
    const isBatteryCargo = /batter|acid/i.test(`${shipment.properShippingName || ''} ${shipment.productDescription || ''}`);
    const unNo = !rawUnCandidate || (rawUnDigits === '2627' && isBatteryCargo) || rawUnDigits === COMPANY_DEFAULTS.unNumber ? COMPANY_DEFAULTS.unNumber : rawUnCandidate;
    const psn = shipment.properShippingName || COMPANY_DEFAULTS.properShippingName;
    const techName = cleanTechnicalName(shipment.productDescription);
    const imoClass = shipment.imoClass || COMPANY_DEFAULTS.imoClass;
    const pg = shipment.packingGroup || COMPANY_DEFAULTS.packingGroup;
    const ems = shipment.emsNumber || COMPANY_DEFAULTS.emsNumber;
    const sgg = shipment.segregationGroup || COMPANY_DEFAULTS.segregationGroup;
    const tareVal = shipment.tareWeightKg || 2200;
    const vgmVal = (shipment.grossWeightKg || 0) + tareVal;

    const sFull = val('box_1_shipper', '');
    let fullShipperSource = '';
    if (sFull && sFull.includes('\n')) {
      fullShipperSource = sFull;
    } else {
      const sName = sFull || shipment.shipperName || COMPANY_DEFAULTS.shipperName;
      let sAddr = shipment.shipperAddress || '';
      if (!sAddr && /exide/i.test(sName)) {
        sAddr = COMPANY_DEFAULTS.shipperAddress;
      }
      fullShipperSource = sAddr ? `${sName}\n${sAddr}` : sName;
    }
    const sParsed = parseCleanShipperBlock(
      fullShipperSource,
      shipment.shipperName || COMPANY_DEFAULTS.shipperName
    );
    let shipperAddrCombined = [sParsed.addr1, sParsed.addr2, sParsed.addr3].filter(Boolean).join('\n') || shipment.shipperAddress || '';
    if (!shipperAddrCombined && /exide/i.test(sParsed.name || shipment.shipperName || '')) {
      shipperAddrCombined = COMPANY_DEFAULTS.shipperAddress;
      sParsed.addr1 = 'EXIDE HOUSE,';
      sParsed.addr2 = '59/E, CHOWRINGHEE ROAD,';
      sParsed.addr3 = 'KOLKATA - 700 020, INDIA';
    }

    const cFull = val('box_6_consignee', '');
    let fullConsigneeSource = '';
    if (cFull && cFull.includes('\n')) {
      fullConsigneeSource = cFull;
    } else {
      const cName = cFull || shipment.consigneeName || '';
      let cAddr = shipment.consigneeAddress || '';
      if (!cAddr && (shipment.finalDestination || shipment.portOfDischarge)) {
        cAddr = shipment.finalDestination || shipment.portOfDischarge || '';
      }
      fullConsigneeSource = cAddr ? `${cName}\n${cAddr}` : cName;
    }
    const cParsed = parseCleanConsigneeBlock(fullConsigneeSource, shipment.consigneeName || '');
    const consigneeAddrCombined = [cParsed.addr1, cParsed.addr2, cParsed.addr3].filter(Boolean).join('\n') || shipment.consigneeAddress || '';

    const carrierDefault = isOneLine
      ? 'ONE LINE'
      : (isMscLine ? 'MSC MEDITERRANEAN SHIPPING COMPANY' : (isDiamond ? 'DIAMOND MARITIME AGENCY PVT LTD' : ''));
    const carrier = val('box_7_carrier', shipment.carrierName || carrierDefault);

    const rawDecl = val(
      'box_22_declarant_details_and_signature',
      val(
        'box_22_shipper_declaration',
        val(
          'box_22_declarant_details',
          val(
            'box_20_container_packing_certificate',
            val('box_20_container_packing_cert', shipment.dgDeclarantName || COMPANY_DEFAULTS.declarantName)
          )
        )
      )
    );
    const defaultDeclarant = isMscLine ? COMPANY_DEFAULTS.declarantNameSlash : COMPANY_DEFAULTS.declarantName;
    const declarant = (!rawDecl || /exide/i.test(rawDecl) || rawDecl === shipment.shipperName)
      ? defaultDeclarant
      : sanitizeLegacyDeclarant(rawDecl, defaultDeclarant);

    const generatedCargo = buildStandardDgCargoDescription(shipment);
    const rawMarks = val('box_14_shipping_marks', '');
    const cargoBlock = sanitizeDgCargoOverride(rawMarks, generatedCargo);



    const data: Record<string, string> = {
      shipperBlock: sParsed.compactBlock,
      shipperName: sParsed.name,
      shipperAddress: shipperAddrCombined,
      shipperAddressLine1: sParsed.addr1,
      shipperAddressLine2: sParsed.addr2,
      shipperAddressLine3: sParsed.addr3,
      consigneeBlock: cParsed.compactBlock,
      consigneeName: cParsed.name,
      consigneeAddress: consigneeAddrCombined,
      consigneeAddressLine1: cParsed.addr1,
      consigneeAddressLine2: cParsed.addr2,
      consigneeAddressLine3: cParsed.addr3,
      additionalHandling: val(
        'box_9_additional_handling_information',
        val('box_9_place_of_receipt', sParsed.onBehalfText || '')
      ),
      bookingNo: val('box_2_transport_document_number', shipment.bookingNumber || ''),
      pageInfo: val('box_3_page_of_page', '1 OF 1'),
      shipperRef: '',
      forwarderRef: '',
      carrierName: carrier,
      vesselVoyage: val(
        'box_10_vessel_and_voyage_number',
        shipment.vesselName ? (shipment.voyageNumber ? `${shipment.vesselName} / ${shipment.voyageNumber}` : shipment.vesselName) : ''
      ),
      portOfLoading: val('box_11_port_of_loading', shipment.portOfLoading || ''),
      portOfDischarge: val('box_12_port_of_discharge', shipment.portOfDischarge || ''),
      destination: val('box_13_destination', shipment.finalDestination || shipment.portOfDischarge || ''),
      emergencyContact: (isOneLine || isMscLine)
        ? `${COMPANY_DEFAULTS.emergencyContactName} MOB : ${sanitizeLegacyEmergencyPhone(shipment.emergencyContactPhone)}`
        : sanitizeLegacyEmergencyPhone(val('box_21_emergency_contact', shipment.emergencyContactPhone || '')),
      cargoDescriptionBlock: cargoBlock,
      box14CargoBlock: cargoBlock,
      grossMass: formatWeightWithKgs(val('box_16_gross_mass_kg', val('box_16_gross_mass', '')), shipment.grossWeightKg),
      netMass: formatWeightWithKgs(val('box_17_net_mass_kg', val('box_17_net_mass', '')), shipment.netWeightKg),
      cube: '',
      totalCube: '',
      unPackingCode: val('un_packing_code', shipment.unPackingCode || COMPANY_DEFAULTS.unPackingCode),
      unCode: val('un_code', unNo),
      containerNo: deduplicateTokens(val('box_19_container_and_seal_number', val('box_19_container_number', shipment.containerNumber || ''))),
      sealNo: deduplicateTokens(val('box_16_seal_number', shipment.sealNumber || '')),
      containerType: val('box_17_container_size_type', isDiamond ? '01X20 GP' : (isOneLine || isMscLine ? "1x20'" : (isNomination || isVstar ? '20 GP' : (shipment.containerType || "20' GP")))),
      tareMass: val('box_19_tare_mass_kg', `${tareVal.toLocaleString()} KGS`),
      totalGrossVgm: vgmVal > 0 ? `${vgmVal.toLocaleString()} KGS` : '',
      packerCompany: shipment.shipperName || COMPANY_DEFAULTS.shipperName,
      shipperCompany: shipment.shipperName || COMPANY_DEFAULTS.shipperName,
      declarantName: declarant,
      shipperDeclarantName: declarant,
      placeAndDate: normalizeDgPlaceDate(val('box_22_place_date', shipment.dgDeclarationPlaceAndDate || '')),
      shipperPlaceAndDate: normalizeDgPlaceDate(val('box_22_place_date', shipment.dgDeclarationPlaceAndDate || '')),
      haulierName: '',
      vehicleRegNo: '',
      unNumber: unNo,
      properShippingName: psn,
      technicalName: techName,
      hazardClass: imoClass,
      subsidiaryRisk: 'NA',
      packingGroup: pg,
      emsNo: ems,
      flashPoint: 'NA',
      marinePollutant: shipment.marinePollutant ? 'YES' : 'NA',
      segregationGroup: sgg,
      outerPackages: `${outerCount} PALLETS`,
      innerPackages: `${innerCount} BOXES`
    };

    doc.render(data);
    const outBlob = doc.getZip().generate({
      type: 'blob',
      mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
    });
    return outBlob;
  } catch (err) {
    console.warn('generatePopulatedDocxBlob error:', err);
    return null;
  }
}

export async function generatePopulatedBlDocxBlob(
  shipment: ExtractedShipmentJSON,
  mappedFields?: MappedManifestField[]
): Promise<Blob | null> {
  try {
    const res = await fetch('/templates/bl/BL_DRAFT.docx');
    if (!res.ok) return null;
    const arrayBuf = await res.arrayBuffer();
    const zip = new PizZip(arrayBuf);
    const doc = new Docxtemplater(zip, {
      paragraphLoop: true,
      linebreaks: true,
      nullGetter: () => '',
      delimiters: { start: '{{', end: '}}' }
    });

    const val = (pred: (id: string, label: string) => boolean, fallback: string = '') => {
      if (mappedFields && mappedFields.length > 0) {
        const match = mappedFields.find((f) => pred(f.fieldId.toLowerCase(), f.labelInTemplate.toLowerCase()));
        if (match && match.value) return match.value;
      }
      return fallback;
    };

    const shipper = val(
      (id, lbl) => id.includes('shipper') || lbl.includes('shipper'),
      buildCleanPartyBlock(shipment.shipperName, shipment.shipperAddress, [
        shipment.shipperIec ? `IEC: ${shipment.shipperIec}` : '',
        shipment.shipperGstin ? `GSTIN: ${shipment.shipperGstin}` : ''
      ])
    );
    const consignee = val(
      (id, lbl) => id.includes('consignee') || lbl.includes('consignee'),
      buildCleanPartyBlock(shipment.consigneeName, shipment.consigneeAddress)
    );
    const notifyParty = val(
      (id, lbl) => id.includes('notify') || lbl.includes('notify party'),
      buildCleanPartyBlock(shipment.notifyPartyName || 'SAME AS CONSIGNEE', shipment.notifyPartyAddress || '')
    );

    const bookingNo = val((id, lbl) => id.includes('booking') || lbl.includes('booking'), shipment.bookingNumber || '');
    const placeOfReceipt = val(
      (id, lbl) => id.includes('place_of_receipt') || lbl.includes('place of receipt'),
      shipment.placeOfReceipt || shipment.portOfLoading || ''
    );
    const vesselVal = val((id, lbl) => id.includes('vessel') || lbl.includes('ocean vessel'), shipment.vesselName || '');
    const voyageVal = val((id, lbl) => id.includes('voyage') || lbl.includes('voyage no'), shipment.voyageNumber || '');
    const vesselVoyage = vesselVal && voyageVal
      ? (vesselVal.includes(voyageVal) ? vesselVal : `${vesselVal} / ${voyageVal}`)
      : (vesselVal || voyageVal || '');
    const pol = val((id, lbl) => id.includes('port_of_loading') || lbl.includes('port of loading'), shipment.portOfLoading || '');
    const pod = val((id, lbl) => id.includes('port_of_discharge') || lbl.includes('port of discharge'), shipment.portOfDischarge || '');
    const placeOfDelivery = val(
      (id, lbl) => id.includes('place_of_delivery') || lbl.includes('place of delivery') || lbl.includes('final destination'),
      shipment.placeOfDelivery || shipment.finalDestination || shipment.portOfDischarge || ''
    );

    const rawMarks = val(
      (id, lbl) => id.includes('shipping_marks') || lbl.includes('marks & nos') || lbl.includes('marks and numbers'),
      shipment.shippingMarks || ''
    );
    const marksAndNumbers = normalizeShippingMarksWithPalletRanges(
      deduplicateMultiLineText(rawMarks),
      shipment.pallets,
      shipment.consigneeName
    );
    const rawCargoDesc = val(
      (id, lbl) => id.includes('cargo_description') || lbl.includes('description of goods') || lbl.includes('particulars'),
      buildStandardBlCargoDescription(shipment)
    );
    const cargoDesc = deduplicateMultiLineText(rawCargoDesc);

    const grossWt = shipment.grossWeightKg > 0 ? `${shipment.grossWeightKg.toFixed(2)} KGS` : '';
    const netWt = shipment.netWeightKg > 0 ? `${shipment.netWeightKg.toFixed(2)} KGS` : '';

    const contCount = shipment.containers && shipment.containers.length > 0 ? shipment.containers.length : 1;
    const pCount = shipment.pallets?.length || shipment.totalPallets || 1;
    const movement = val((id, lbl) => id.includes('movement') || lbl.includes('movement type'), shipment.movementType || 'FCL / CY');
    const freight = '';

    const totalContainersPackages = `${String(contCount).padStart(2, '0')} / ${pCount} PLTS`;

    const isMulti = shipment.containers && shipment.containers.length > 1;

    const containers = (shipment.containers && shipment.containers.length > 0)
      ? shipment.containers.map((c, idx) => {
          const cPallets = c.palletIndices && c.palletIndices.length > 0 && shipment.pallets
            ? c.palletIndices.map((i) => shipment.pallets[i]).filter(Boolean)
            : [];
          const cPalletCount = cPallets.length > 0 ? cPallets.length : Math.round(pCount / shipment.containers!.length);
          const cGross = cPallets.length > 0
            ? cPallets.reduce((s, p) => s + (p.grossWeightKg || 0), 0)
            : (shipment.grossWeightKg / shipment.containers!.length);
          const cNet = cPallets.length > 0
            ? cPallets.reduce((s, p) => s + (p.netWeightKg || 0), 0)
            : (shipment.netWeightKg / shipment.containers!.length);

          return {
            containerNo: c.containerNumber || `Container ${idx + 1}`,
            sealNo: c.sealNumber || '',
            pallets: `${cPalletCount} PALLETS`,
            grossWeight: cGross > 0 ? cGross.toFixed(2) : '',
            netWeight: cNet > 0 ? cNet.toFixed(2) : ''
          };
        })
      : [
          {
            containerNo: shipment.containerNumber || '',
            sealNo: shipment.sealNumber || '',
            pallets: `${pCount} PALLETS`,
            grossWeight: shipment.grossWeightKg > 0 ? shipment.grossWeightKg.toFixed(2) : '',
            netWeight: shipment.netWeightKg > 0 ? shipment.netWeightKg.toFixed(2) : ''
          }
        ];

    // 1. Shipper Name & Address resolution (supports split lines and fallback)
    const sLines = (shipper || '').split('\n').map((l) => l.trim()).filter(Boolean);
    const sName = shipment.shipperName || (sLines.length > 0 ? sLines[0] : COMPANY_DEFAULTS.shipperName);
    let sAddr = sLines.length > 1 ? sLines.slice(1).join('\n') : '';
    if (!sAddr) {
      const parts = [
        shipment.shipperAddress,
        shipment.shipperIec ? `IEC: ${shipment.shipperIec}` : '',
        shipment.shipperGstin ? `GSTIN: ${shipment.shipperGstin}` : ''
      ].filter(Boolean);
      sAddr = parts.length > 0 ? parts.join('\n') : 'EXIDE HOUSE,\n59E, CHOWRINGHEE ROAD,\nKOLKATA – 700 020, INDIA';
    }

    // 2. Consignee Name & Address resolution
    const cLines = (consignee || '').split('\n').map((l) => l.trim()).filter(Boolean);
    const cName = shipment.consigneeName || (cLines.length > 0 ? cLines[0] : '');
    let cAddr = cLines.length > 1 ? cLines.slice(1).join('\n') : (shipment.consigneeAddress || '');
    if (!cAddr && (shipment.finalDestination || shipment.portOfDischarge)) {
      cAddr = shipment.finalDestination || shipment.portOfDischarge || '';
    }

    // 3. Notify Party Name & Address resolution
    const nLines = (notifyParty || '').split('\n').map((l) => l.trim()).filter(Boolean);
    const nName = shipment.notifyPartyName || (nLines.length > 0 ? nLines[0] : 'SAME AS CONSIGNEE');
    let nAddr = nLines.length > 1 ? nLines.slice(1).join('\n') : (shipment.notifyPartyAddress || '');
    if (!nAddr && !nName.toUpperCase().includes('SAME AS CONSIGNEE')) {
      nAddr = cAddr;
    }

    const templateData = {
      shipper,
      shipperName: sName,
      shipperAddress: sAddr,
      bookingNo,
      consignee,
      consigneeName: cName,
      consigneeAddress: cAddr,
      notifyParty,
      notifyPartyName: nName,
      notifyPartyAddress: nAddr,
      vesselVoyage,
      placeOfReceipt,
      portOfLoading: pol,
      portOfDischarge: pod,
      portOfDelivery: placeOfDelivery,
      marksAndNumbers,
      cargoDescription: cargoDesc,
      grossWeightKgs: grossWt,
      netWeightKgs: netWt,
      totalContainersPackages,
      movement,
      freight,
      containers,
      isMulti: Boolean(isMulti),
      containerCount: contCount,
      totalPallets: `${pCount} PALLETS`,
      totalGross: shipment.grossWeightKg > 0 ? shipment.grossWeightKg.toFixed(2) : '',
      totalNet: shipment.netWeightKg > 0 ? shipment.netWeightKg.toFixed(2) : ''
    };

    doc.render(templateData);
    const outBlob = doc.getZip().generate({
      type: 'blob',
      mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      compression: 'DEFLATE'
    });
    return outBlob;
  } catch (err) {
    console.warn('generatePopulatedBlDocxBlob error:', err);
    return null;
  }
}

/**
 * Generates an editable Microsoft Word OpenXML (.docx) or Excel (.xlsx) archive without external heavy binary dependencies
 */
export async function exportManifestToDocx(
  shipment: ExtractedShipmentJSON,
  format: FormatSchemaJSON,
  mappedFields: MappedManifestField[],
  options: ManifestExportOptions = {}
): Promise<Blob> {
  const isDg = format.documentType === 'DG';
  const tmplId: DgTemplateId = (
    format?.formatId && format.formatId in DG_TEMPLATE_DEFINITIONS
      ? format.formatId
      : detectRecommendedDgTemplate(shipment.carrierName)
  ) as DgTemplateId;

  // 1. Direct Binary Master Template Slot-In for Excel Templates (KMTC_DG, CMA_CGM_DG)
  if (isDg && (tmplId === 'KMTC_DG' || tmplId === 'CMA_CGM_DG')) {
    try {
      const templateFilename = `${tmplId}.xlsx`;
      const res = await fetch(`/templates/dg/${templateFilename}`);
      if (res.ok) {
        const arrayBuf = await res.arrayBuffer();
        const zip = new PizZip(arrayBuf);
        let sheetXml = zip.file('xl/worksheets/sheet1.xml')?.asText() || '';

        const val = (id: string, fallback: string) => {
          if (mappedFields && mappedFields.length > 0) {
            const match = mappedFields.find((f) => f.fieldId.toLowerCase() === id.toLowerCase());
            if (match && match.value) return match.value;
          }
          return fallback;
        };

        const sFull = val('box_1_shipper', '');
        let fullShipperSource = '';
        if (sFull && sFull.includes('\n')) {
          fullShipperSource = sFull;
        } else {
          const sName = sFull || shipment.shipperName || 'Exide Industries Limited';
          const sAddr = shipment.shipperAddress || '';
          fullShipperSource = sAddr ? `${sName}\n${sAddr}` : sName;
        }
        const sParsed = parseCleanShipperBlock(fullShipperSource, shipment.shipperName || 'Exide Industries Limited');
        if (!sParsed.addr1) {
          let sLines: string[] = [];
          if (shipment.shipperAddress) {
            sLines = shipment.shipperAddress.includes('\n')
              ? shipment.shipperAddress.split('\n').map((l) => l.trim()).filter(Boolean)
              : shipment.shipperAddress.split(',').map((l) => l.trim()).filter(Boolean);
          }
          if (sLines.length > 0) {
            sParsed.addr1 = sLines[0] || '';
            sParsed.addr2 = sLines[1] || '';
            sParsed.addr3 = sLines.length > 2 ? sLines.slice(2).join(', ') : '';
          } else if (/exide/i.test(sParsed.name || shipment.shipperName || '')) {
            sParsed.addr1 = 'EXIDE HOUSE,';
            sParsed.addr2 = '59/E, CHOWRINGHEE ROAD,';
            sParsed.addr3 = 'KOLKATA -700 020, INDIA';
          }
        } else if (!sParsed.addr3 && shipment.shipperGstin) {
          sParsed.addr3 = `GSTIN: ${shipment.shipperGstin}`;
        }

        const cFull = val('box_6_consignee', '');
        let fullConsigneeSource = '';
        if (cFull && cFull.includes('\n')) {
          fullConsigneeSource = cFull;
        } else {
          const cName = cFull || shipment.consigneeName || '';
          const cAddr = shipment.consigneeAddress || '';
          fullConsigneeSource = cAddr ? `${cName}\n${cAddr}` : cName;
        }
        const cParsed = parseCleanConsigneeBlock(fullConsigneeSource, shipment.consigneeName || '');
        if (!cParsed.addr1) {
          let cLines: string[] = [];
          if (shipment.consigneeAddress) {
            cLines = shipment.consigneeAddress.includes('\n')
              ? shipment.consigneeAddress.split('\n').map((l) => l.trim()).filter(Boolean)
              : shipment.consigneeAddress.split(',').map((l) => l.trim()).filter(Boolean);
          }
          if (cLines.length > 0) {
            cParsed.addr1 = cLines[0] || '';
            cParsed.addr2 = cLines[1] || '';
            cParsed.addr3 = cLines.length > 2 ? cLines.slice(2).join(', ') : '';
          }
        }

        const livePalletCount = shipment.pallets && shipment.pallets.length > 0 ? shipment.pallets.length : 0;
        const liveBoxCount = shipment.pallets && shipment.pallets.length > 0
          ? shipment.pallets.reduce((s, p) => s + (p.boxCount || 0), 0)
          : 0;
        const outerCount = livePalletCount || shipment.totalPallets || shipment.outerPackagingCount || 0;
        const innerCount = liveBoxCount || shipment.totalBoxes || shipment.innerPackageCount || shipment.totalPackages || 0;
        const rawUnCandidate = val('box_15_un_number', val('un_number', shipment.unNumber || '')).trim();
        const rawUnDigits = rawUnCandidate.replace(/\D/g, '');
        const isBatteryCargo = /batter|acid/i.test(`${shipment.properShippingName || ''} ${shipment.productDescription || ''}`);
        const unNo = !rawUnCandidate || (rawUnDigits === '2627' && isBatteryCargo) || rawUnDigits === COMPANY_DEFAULTS.unNumber ? COMPANY_DEFAULTS.unNumber : rawUnCandidate;
        const psn = shipment.properShippingName || COMPANY_DEFAULTS.properShippingName;
        const techName = cleanTechnicalName(shipment.productDescription);
        const imoClass = shipment.imoClass || COMPANY_DEFAULTS.imoClass;
        const pg = shipment.packingGroup || COMPANY_DEFAULTS.packingGroup;
        const ems = shipment.emsNumber || COMPANY_DEFAULTS.emsNumber;
        const sgg = shipment.segregationGroup || COMPANY_DEFAULTS.segregationGroup;
        const carrierDefault = tmplId === 'CMA_CGM_DG'
          ? 'CMA-CGM AGENCIES INDIA PVT. LTD.'
          : 'KOREA MARINE TRANSPORT CO. LTD.';
        const carrier = val('box_7_carrier', shipment.carrierName || carrierDefault);
        const defaultDeclarant = tmplId === 'CMA_CGM_DG'
          ? `${COMPANY_DEFAULTS.emergencyContactName}, Manager - Exports, Tel: +91 ${COMPANY_DEFAULTS.emergencyContactPhone}`
          : (tmplId === 'KMTC_DG' ? `${COMPANY_DEFAULTS.emergencyContactName} / MANAGER EXPORTS` : COMPANY_DEFAULTS.declarantName);
        const rawDeclExcel = val(
          'box_20_container_packing_certificate',
          val(
            'box_22_declarant_details',
            shipment.dgDeclarantName || defaultDeclarant
          )
        );
        const declarant = (!rawDeclExcel || /exide/i.test(rawDeclExcel) || rawDeclExcel === shipment.shipperName)
          ? defaultDeclarant
          : sanitizeLegacyDeclarant(rawDeclExcel, defaultDeclarant);

        const shipperCompany = shipment.shipperName || 'EXIDE INDUSTRIES LTD';
        const defaultShipperDeclarant = tmplId === 'KMTC_DG'
          ? `${COMPANY_DEFAULTS.emergencyContactName} / MANAGER EXPORT / ${shipperCompany.toUpperCase()}`
          : (tmplId === 'CMA_CGM_DG' ? defaultDeclarant : COMPANY_DEFAULTS.declarantName);

        const rawShipperDecl = val('box_22_declarant_details', '');
        const shipperDeclarant = (!rawShipperDecl || (/exide/i.test(rawShipperDecl) && !/amit\s*pal/i.test(rawShipperDecl)))
          ? defaultShipperDeclarant
          : sanitizeLegacyDeclarant(rawShipperDecl, defaultShipperDeclarant);

        const placeDate = normalizeDgPlaceDate(val('box_22_place_date', shipment.dgDeclarationPlaceAndDate || ''));

        const rawEmergency = val('box_21_emergency_contact', shipment.emergencyContactPhone || '');
        const cleanEmergency = (/handling\s*instructions/i.test(rawEmergency) || !rawEmergency.trim())
          ? ''
          : (/9830/i.test(rawEmergency) ? sanitizeLegacyEmergencyPhone(rawEmergency) : rawEmergency.trim());

        let rawGrossMass = formatWeightWithKgs(val('box_16_gross_mass_kg', val('box_16_gross_mass', '')), shipment.grossWeightKg);
        rawGrossMass = rawGrossMass.replace(/^GR\s*WT\s*[:\s-]*/i, '');
        let rawNetMass = formatWeightWithKgs(val('box_17_net_mass_kg', val('box_17_net_mass', '')), shipment.netWeightKg);
        rawNetMass = rawNetMass.replace(/^NT\s*WT\s*[:\s-]*/i, '');

        const kmtcOuter = outerCount > 0 ? `${outerCount} PALLETS` : (innerCount > 0 ? `${innerCount} FIBREBOARD BOXES` : '');
        const kmtcInner = innerCount > 0 ? `${innerCount} BOXES` : '';

        const tags: Record<string, string> = {
          shipperName: sParsed.name,
          shipperAddressLine1: sParsed.addr1,
          shipperAddressLine2: sParsed.addr2,
          shipperAddressLine3: sParsed.addr3,
          consigneeName: cParsed.name,
          consigneeAddressLine1: cParsed.addr1,
          consigneeAddressLine2: cParsed.addr2,
          consigneeAddressLine3: cParsed.addr3,
          shipperRef: '',
          emergencyContact: cleanEmergency,
          carrierName: carrier,
          bookingNo: val('box_2_transport_document_number', shipment.bookingNumber || ''),
          declarantName: declarant,
          packerCompany: shipperCompany,
          shipperDeclarantName: shipperDeclarant,
          placeAndDate: placeDate,
          vesselVoyage: val(
            'box_10_vessel_and_voyage_number',
            shipment.vesselName ? (shipment.voyageNumber ? `${shipment.vesselName} / ${shipment.voyageNumber}` : shipment.vesselName) : ''
          ),
          portOfLoading: val('box_11_port_of_loading', shipment.portOfLoading || ''),
          containerNo: deduplicateTokens(val('box_19_container_and_seal_number', val('box_19_container_number', shipment.containerNumber || ''))),
          sealNo: deduplicateTokens(val('box_16_seal_number', shipment.sealNumber || '')),
          containerType: val('box_17_container_size_type', shipment.containerType || "1x20'FT"),
          portOfDischarge: val('box_12_port_of_discharge', shipment.portOfDischarge || ''),
          destination: val('box_13_destination', shipment.finalDestination || shipment.portOfDischarge || ''),
          unNumber: unNo,
          grossMass: rawGrossMass,
          netMass: rawNetMass,
          properShippingName: psn,
          technicalName: techName,
          outerPackages: (tmplId === 'KMTC_DG' || tmplId === 'CMA_CGM_DG') ? kmtcOuter : (outerCount > 0 ? (innerCount > 0 ? `${innerCount} FIBREBOARD BOXES IN ${outerCount} PALLETS` : `${outerCount} PALLETS`) : ''),
          innerPackages: tmplId === 'KMTC_DG' ? kmtcInner : (innerCount > 0 ? `${innerCount} BOXES` : 'EACH BOX HAS 1 BATTERY'),
          hazardClass: imoClass,
          subsidiaryRisk: 'NA',
          packingGroup: pg,
          unPackingCode: val('un_packing_code', shipment.unPackingCode || COMPANY_DEFAULTS.unPackingCode),
          unCode: val('un_code', unNo),
          emsNo: ems,
          flashPoint: 'NA',
          marinePollutant: shipment.marinePollutant ? 'YES' : 'NA',
          segregationGroup: sgg
        };

        const escapeXml = (str: string) => {
          return String(str || '')
            .replace(/&/g, '&amp;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;')
            .replace(/'/g, '&apos;');
        };

        for (const [tagKey, tagVal] of Object.entries(tags)) {
          const escaped = escapeXml(tagVal);
          sheetXml = sheetXml.replaceAll(`{{${tagKey}}}`, escaped);
          sheetXml = sheetXml.replaceAll(`{${tagKey}}`, escaped);
        }

        zip.file('xl/worksheets/sheet1.xml', sheetXml);

        let sstXml = zip.file('xl/sharedStrings.xml')?.asText() || '';
        if (sstXml) {
          for (const [tagKey, tagVal] of Object.entries(tags)) {
            const escaped = escapeXml(tagVal);
            sstXml = sstXml.replaceAll(`{{${tagKey}}}`, escaped);
            sstXml = sstXml.replaceAll(`{${tagKey}}`, escaped);
          }
          zip.file('xl/sharedStrings.xml', sstXml);
        }
        const outBlob = zip.generate({
          type: 'blob',
          mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
        });
        return outBlob;
      }
    } catch (e) {
      console.warn('PizZip Excel master template slot-in failed, falling back:', e);
    }
  }

  // 2. Direct Binary Master Template Slot-In for Word Templates (.docx)
  if (isDg) {
    try {
      const docxBlob = await generatePopulatedDocxBlob(shipment, tmplId, mappedFields);
      if (docxBlob) {
        return docxBlob;
      }
    } catch (e) {
      console.warn('Direct DOCX master template slot-in failed, falling back:', e);
    }
  } else {
    try {
      const blBlob = await generatePopulatedBlDocxBlob(shipment, mappedFields);
      if (blBlob) {
        return blBlob;
      }
    } catch (e) {
      console.warn('Direct BL master template slot-in failed, falling back:', e);
    }
  }

  // 3. Fallback / Standard Ocean B/L Draft via dynamic JSZip XML assembly
  const zip = new JSZip();

  // 1. [Content_Types].xml
  const contentTypesXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>
  <Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/>
</Types>`;
  zip.file('[Content_Types].xml', contentTypesXml);

  // 2. _rels/.rels
  const rootRelsXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>
</Relationships>`;
  zip.file('_rels/.rels', rootRelsXml);

  // 3. word/_rels/document.xml.rels
  const docRelsXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>
</Relationships>`;
  zip.file('word/_rels/document.xml.rels', docRelsXml);

  // 4. word/styles.xml
  const stylesXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:docDefaults>
    <w:rPrDefault>
      <w:rPr>
        <w:rFonts w:ascii="Arial" w:hAnsi="Arial" w:cs="Arial"/>
        <w:sz w:val="20"/>
        <w:color w:val="0F172A"/>
      </w:rPr>
    </w:rPrDefault>
  </w:docDefaults>
  <w:style w:type="paragraph" w:default="1" w:styleId="Normal">
    <w:name w:val="Normal"/>
    <w:qFormat/>
  </w:style>
</w:styles>`;
  zip.file('word/styles.xml', stylesXml);

  // Helper to format text with line breaks into OpenXML runs
  const makeTextRuns = (text: string, bold: boolean = false, sizeHalfPts: number = 20, colorHex: string = '0F172A'): string => {
    if (!text) {
      return `<w:r><w:rPr><w:i/><w:color w:val="94A3B8"/></w:rPr><w:t>---</w:t></w:r>`;
    }
    const lines = text.split('\n');
    return lines.map((line, idx) => `
      <w:r>
        <w:rPr>
          ${bold ? '<w:b/>' : ''}
          <w:sz w:val="${sizeHalfPts}"/>
          <w:color w:val="${colorHex}"/>
        </w:rPr>
        <w:t xml:space="preserve">${escapeXml(line)}</w:t>
      </w:r>
      ${idx < lines.length - 1 ? '<w:r><w:br/></w:r>' : ''}
    `).join('');
  };

  // 5. word/document.xml
  let tableGridXml = '';
  let tableRowsXml = '';

  if (!isDg) {
    // Generate Exact Standard Maritime Bill of Lading Word Table
    const val = (pred: (id: string, label: string) => boolean) => findFieldValue(mappedFields, pred);

    const shipper = val((id, lbl) => id.includes('shipper') || lbl.includes('shipper')) ||
      buildCleanPartyBlock(shipment.shipperName, shipment.shipperAddress, [
        shipment.shipperIec ? `IEC: ${shipment.shipperIec}` : '',
        shipment.shipperGstin ? `GSTIN: ${shipment.shipperGstin}` : ''
      ]);
    const consignee = val((id, lbl) => id.includes('consignee') || lbl.includes('consignee')) ||
      buildCleanPartyBlock(shipment.consigneeName, shipment.consigneeAddress);
    const notifyParty = val((id, lbl) => id.includes('notify') || lbl.includes('notify party')) ||
      buildCleanPartyBlock(shipment.notifyPartyName || 'SAME AS CONSIGNEE', shipment.notifyPartyAddress || '');

    const bookingNo = val((id, lbl) => id.includes('booking') || lbl.includes('booking')) || shipment.bookingNumber || '';
    const rawExportRefs = val((id, lbl) => id.includes('export_reference') || lbl.includes('export ref') || lbl.includes("shipper's ref")) ||
      shipment.shipperReference || shipment.invoiceNumbers?.join(', ') || '';
    const exportRefs = deduplicateMultiLineText(rawExportRefs);

    const placeOfReceipt = val((id, lbl) => id.includes('place_of_receipt') || lbl.includes('place of receipt')) || shipment.placeOfReceipt || shipment.portOfLoading || '';
    const vesselVal = val((id, lbl) => id.includes('vessel') || lbl.includes('ocean vessel')) || shipment.vesselName || '';
    const voyageVal = val((id, lbl) => id.includes('voyage') || lbl.includes('voyage no')) || shipment.voyageNumber || '';
    const vesselVoyage = vesselVal && voyageVal
      ? (vesselVal.includes(voyageVal) ? vesselVal : `${vesselVal} / ${voyageVal}`)
      : (vesselVal || voyageVal || '');
    const pol = val((id, lbl) => id.includes('port_of_loading') || lbl.includes('port of loading')) || shipment.portOfLoading || '';
    const pod = val((id, lbl) => id.includes('port_of_discharge') || lbl.includes('port of discharge')) || shipment.portOfDischarge || '';
    const placeOfDelivery = val((id, lbl) => id.includes('place_of_delivery') || lbl.includes('place of delivery') || lbl.includes('final destination')) ||
      shipment.placeOfDelivery || shipment.finalDestination || shipment.portOfDischarge || '';

    const rawMarks = val((id, lbl) => id.includes('shipping_marks') || lbl.includes('marks & nos') || lbl.includes('marks and numbers')) || shipment.shippingMarks || '';
    const marksAndNumbers = normalizeShippingMarksWithPalletRanges(
      deduplicateMultiLineText(rawMarks),
      shipment.pallets,
      shipment.consigneeName
    );
    const rawCargoDesc = val((id, lbl) => id.includes('cargo_description') || lbl.includes('description of goods') || lbl.includes('particulars')) || buildStandardBlCargoDescription(shipment);
    const cargoDesc = deduplicateMultiLineText(rawCargoDesc);

    const grossWt = val((id, lbl) => id.includes('gross_weight') || lbl.includes('gross weight')) || (shipment.grossWeightKg > 0 ? `${shipment.grossWeightKg.toFixed(2)} KGS` : '');
    const netWt = val((id, lbl) => id.includes('net_weight') || lbl.includes('net weight')) || (shipment.netWeightKg > 0 ? `${shipment.netWeightKg.toFixed(2)} KGS` : '');

    const contCount = shipment.containers && shipment.containers.length > 0 ? shipment.containers.length : 1;
    const pCount = shipment.pallets?.length || shipment.totalPallets || 1;
    const movement = val((id, lbl) => id.includes('movement') || lbl.includes('movement type')) || shipment.movementType || 'FCL / CY';
    const freightTerms = '';

    // Standard 5-column grid matching official BL_DRAFT.docx (Total: 10319 dxa)
    tableGridXml = `
      <w:tblGrid>
        <w:gridCol w:w="2381"/>
        <w:gridCol w:w="1134"/>
        <w:gridCol w:w="2268"/>
        <w:gridCol w:w="2902"/>
        <w:gridCol w:w="1634"/>
      </w:tblGrid>
    `;

    const makeCell = (
      content: string,
      widthDxa: number,
      cellOpts: {
        gridSpan?: number;
        boldLabel?: string;
        bgColor?: string;
        align?: 'left' | 'right' | 'center';
      } = {}
    ): string => {
      const { gridSpan, boldLabel, bgColor, align = 'left' } = cellOpts;
      const trimmed = (content || '').trim();
      const isBlockParagraphs = trimmed.startsWith('<w:p');

      let bodyXml = '';
      if (boldLabel) {
        bodyXml += `
          <w:p>
            <w:pPr><w:spacing w:before="0" w:after="40"/></w:pPr>
            <w:r>
              <w:rPr><w:b/><w:sz w:val="15"/><w:color w:val="334155"/></w:rPr>
              <w:t xml:space="preserve">${escapeXml(boldLabel)}</w:t>
            </w:r>
          </w:p>`;
      }

      if (isBlockParagraphs) {
        bodyXml += trimmed;
      } else if (trimmed.length > 0) {
        bodyXml += `
          <w:p>
            <w:pPr>
              <w:jc w:val="${align}"/>
              <w:spacing w:before="0" w:after="0"/>
            </w:pPr>
            ${content}
          </w:p>`;
      } else if (!boldLabel) {
        // Microsoft Word strictly requires at least one paragraph inside every table cell
        bodyXml += `
          <w:p>
            <w:pPr><w:spacing w:before="0" w:after="0"/></w:pPr>
          </w:p>`;
      }

      return `
        <w:tc>
          <w:tcPr>
            ${gridSpan && gridSpan > 1 ? `<w:gridSpan w:val="${gridSpan}"/>` : ''}
            <w:tcW w:w="${widthDxa}" w:type="dxa"/>
            ${bgColor ? `<w:shd w:val="clear" w:color="auto" w:fill="${bgColor}"/>` : ''}
            <w:tcBorders>
              <w:top w:val="single" w:sz="6" w:space="0" w:color="000000"/>
              <w:left w:val="single" w:sz="6" w:space="0" w:color="000000"/>
              <w:bottom w:val="single" w:sz="6" w:space="0" w:color="000000"/>
              <w:right w:val="single" w:sz="6" w:space="0" w:color="000000"/>
            </w:tcBorders>
            <w:tcMar>
              <w:top w:w="80" w:type="dxa"/>
              <w:bottom w:w="80" w:type="dxa"/>
              <w:left w:w="120" w:type="dxa"/>
              <w:right w:w="120" w:type="dxa"/>
            </w:tcMar>
          </w:tcPr>
          ${bodyXml}
        </w:tc>
      `;
    };

    // Table 0 (Main B/L Grid: Rows 0-7)
    tableRowsXml = `
      <w:tr>
        <w:trPr><w:cantSplit/></w:trPr>
        ${makeCell(makeTextRuns(shipper, false, 19), 5783, { gridSpan: 3, boldLabel: 'Shipper:' })}
        ${makeCell(makeTextRuns(bookingNo || '---', true, 20), 4536, { gridSpan: 2, boldLabel: 'BOOKING NO:' })}
      </w:tr>

      <w:tr>
        <w:trPr><w:cantSplit/></w:trPr>
        ${makeCell(makeTextRuns(consignee, false, 19), 5783, { gridSpan: 3, boldLabel: 'Consignee:' })}
        ${makeCell(makeTextRuns(exportRefs || '---', false, 18), 4536, { gridSpan: 2, boldLabel: 'Export / Shipper References:' })}
      </w:tr>

      <w:tr>
        <w:trPr><w:cantSplit/></w:trPr>
        ${makeCell(makeTextRuns(notifyParty, false, 19), 5783, { gridSpan: 3, boldLabel: 'Notify Party:' })}
        ${makeCell(makeTextRuns(shipment.carrierName || shipment.forwarderReference || '---', false, 18), 4536, { gridSpan: 2, boldLabel: 'Carrier / Forwarder Details:' })}
      </w:tr>

      <w:tr>
        <w:trPr><w:cantSplit/></w:trPr>
        ${makeCell(makeTextRuns(vesselVoyage || '---', true, 19), 5783, { gridSpan: 3, boldLabel: 'Vessel and Voyage No:' })}
        ${makeCell(makeTextRuns(placeOfReceipt, false, 19), 4536, { gridSpan: 2, boldLabel: 'Place of Receipt:' })}
      </w:tr>

      <w:tr>
        <w:trPr><w:cantSplit/></w:trPr>
        ${makeCell(makeTextRuns(pol, false, 19), 2381, { gridSpan: 1, boldLabel: 'Port of Loading:' })}
        ${makeCell(makeTextRuns(pod || '---', false, 19), 3402, { gridSpan: 2, boldLabel: 'Port of Discharge:' })}
        ${makeCell(makeTextRuns(placeOfDelivery || '---', false, 19), 4536, { gridSpan: 2, boldLabel: 'Port of Delivery:' })}
      </w:tr>

      <w:tr>
        <w:trPr><w:cantSplit/></w:trPr>
        ${makeCell('', 3515, { gridSpan: 2, boldLabel: 'Container Nos. Marks & Numbers', bgColor: 'F8FAFC' })}
        ${makeCell('', 5170, { gridSpan: 2, boldLabel: 'Number and Kind of Packages  Description of Goods', bgColor: 'F8FAFC' })}
        ${makeCell('', 1634, { gridSpan: 1, boldLabel: 'Gross Weight', bgColor: 'F8FAFC', align: 'right' })}
      </w:tr>

      <w:tr>
        <w:trPr><w:cantSplit/></w:trPr>
        ${makeCell(
          makeTextRuns(marksAndNumbers || '---', false, 18),
          3515,
          { gridSpan: 2 }
        )}
        ${makeCell(makeTextRuns(cargoDesc, false, 18), 5170, { gridSpan: 2 })}
        ${makeCell(
          `<w:p><w:pPr><w:jc w:val="right"/><w:spacing w:before="0" w:after="80"/></w:pPr>${makeTextRuns(grossWt || '---', true, 20)}</w:p>` +
          (netWt ? `<w:p><w:pPr><w:jc w:val="right"/><w:spacing w:before="80" w:after="0"/></w:pPr><w:r><w:rPr><w:b/><w:sz w:val="15"/><w:color w:val="334155"/></w:rPr><w:t>NET WEIGHT</w:t></w:r></w:p><w:p><w:pPr><w:jc w:val="right"/><w:spacing w:before="0" w:after="0"/></w:pPr>${makeTextRuns(netWt, true, 19)}</w:p>` : ''),
          1634,
          { gridSpan: 1, align: 'right' }
        )}
      </w:tr>

      <w:tr>
        <w:trPr><w:cantSplit/></w:trPr>
        ${makeCell(makeTextRuns(`${String(contCount).padStart(2, '0')} / ${pCount} PLTS`, true, 19), 5783, { gridSpan: 3, boldLabel: 'Total No. of Containers /Packages:', bgColor: 'F8FAFC' })}
        ${makeCell(makeTextRuns(movement, true, 19), 2902, { gridSpan: 1, boldLabel: 'Movement:', bgColor: 'F8FAFC' })}
        ${makeCell(makeTextRuns(freightTerms, true, 19, 'B91C1C'), 1634, { gridSpan: 1, boldLabel: 'Freight:', bgColor: 'F8FAFC' })}
      </w:tr>
    `;

    // Table 1 (Equipment / Container Breakdown Table: Separate Table matching BL DRAFT.docx)
    // Grid: 3568, 1892, 1892, 1532, 1494 (Total: 10,378 dxa)
    const makeContCell = (content: string, widthDxa: number, cellOpts: { bold?: boolean; bgColor?: string; align?: 'left' | 'right' } = {}) => {
      const { bold = false, bgColor, align = 'left' } = cellOpts;
      return `
        <w:tc>
          <w:tcPr>
            <w:tcW w:w="${widthDxa}" w:type="dxa"/>
            ${bgColor ? `<w:shd w:val="clear" w:color="auto" w:fill="${bgColor}"/>` : ''}
            <w:tcBorders>
              <w:top w:val="single" w:sz="4" w:space="0" w:color="000000"/>
              <w:left w:val="single" w:sz="4" w:space="0" w:color="000000"/>
              <w:bottom w:val="single" w:sz="4" w:space="0" w:color="000000"/>
              <w:right w:val="single" w:sz="4" w:space="0" w:color="000000"/>
            </w:tcBorders>
            <w:tcMar>
              <w:top w:w="60" w:type="dxa"/>
              <w:bottom w:w="60" w:type="dxa"/>
              <w:left w:w="100" w:type="dxa"/>
              <w:right w:w="100" w:type="dxa"/>
            </w:tcMar>
          </w:tcPr>
          <w:p>
            <w:pPr>
              ${align === 'right' ? '<w:jc w:val="right"/>' : ''}
              <w:spacing w:before="0" w:after="0"/>
            </w:pPr>
            <w:r>
              <w:rPr>
                ${bold ? '<w:b/>' : ''}
                <w:rFonts w:ascii="Calibri" w:hAnsi="Calibri"/>
                <w:sz w:val="18"/>
              </w:rPr>
              <w:t xml:space="preserve">${escapeXml(content)}</w:t>
            </w:r>
          </w:p>
        </w:tc>
      `;
    };

    let table1Rows = `
      <w:tr>
        <w:trPr><w:tblHeader/><w:cantSplit/></w:trPr>
        ${makeContCell('CONT.NO.', 3568, { bold: true, bgColor: 'F1F5F9' })}
        ${makeContCell('Seal no.', 1892, { bold: true, bgColor: 'F1F5F9' })}
        ${makeContCell('Pallets', 1892, { bold: true, bgColor: 'F1F5F9' })}
        ${makeContCell('Gr.wt. kgs', 1532, { bold: true, bgColor: 'F1F5F9', align: 'right' })}
        ${makeContCell('Nt.wt.kgs', 1494, { bold: true, bgColor: 'F1F5F9', align: 'right' })}
      </w:tr>
    `;

    if (shipment.containers && shipment.containers.length > 1) {
      shipment.containers.forEach((cont, cIdx) => {
        const cPallets = cont.palletIndices && cont.palletIndices.length > 0 && shipment.pallets
          ? cont.palletIndices.map((i) => shipment.pallets[i]).filter(Boolean)
          : [];
        const cPalletCount = cPallets.length > 0 ? cPallets.length : Math.round(pCount / shipment.containers!.length);
        const cGross = cPallets.length > 0
          ? cPallets.reduce((s, p) => s + (p.grossWeightKg || 0), 0)
          : (shipment.grossWeightKg / shipment.containers!.length);
        const cNet = cPallets.length > 0
          ? cPallets.reduce((s, p) => s + (p.netWeightKg || 0), 0)
          : (shipment.netWeightKg / shipment.containers!.length);

        table1Rows += `
          <w:tr>
            <w:trPr><w:cantSplit/></w:trPr>
            ${makeContCell(cont.containerNumber || `Container ${cIdx + 1}`, 3568, { bold: true })}
            ${makeContCell(cont.sealNumber || '---', 1892)}
            ${makeContCell(`${cPalletCount} PALLET`, 1892)}
            ${makeContCell(cGross > 0 ? cGross.toFixed(2) : '0.00', 1532, { align: 'right' })}
            ${makeContCell(cNet > 0 ? cNet.toFixed(2) : '0.00', 1494, { align: 'right' })}
          </w:tr>
        `;
      });

      // Total summary row for multi-container
      table1Rows += `
        <w:tr>
          <w:trPr><w:cantSplit/></w:trPr>
          ${makeContCell(`TOTAL (${shipment.containers.length} CONTAINERS)`, 3568, { bold: true, bgColor: 'F1F5F9' })}
          ${makeContCell('—', 1892, { bgColor: 'F1F5F9' })}
          ${makeContCell(`${pCount} PALLET`, 1892, { bold: true, bgColor: 'F1F5F9' })}
          ${makeContCell(shipment.grossWeightKg.toFixed(2), 1532, { bold: true, bgColor: 'F1F5F9', align: 'right' })}
          ${makeContCell(shipment.netWeightKg.toFixed(2), 1494, { bold: true, bgColor: 'F1F5F9', align: 'right' })}
        </w:tr>
      `;
    } else {
      table1Rows += `
        <w:tr>
          <w:trPr><w:cantSplit/></w:trPr>
          ${makeContCell(shipment.containerNumber || '---', 3568, { bold: true })}
          ${makeContCell(shipment.sealNumber || '---', 1892)}
          ${makeContCell(`${pCount} PALLET`, 1892)}
          ${makeContCell(shipment.grossWeightKg > 0 ? shipment.grossWeightKg.toFixed(2) : '0.00', 1532, { align: 'right' })}
          ${makeContCell(shipment.netWeightKg > 0 ? shipment.netWeightKg.toFixed(2) : '0.00', 1494, { align: 'right' })}
        </w:tr>
      `;
    }

    (tableRowsXml as any) = { table0Rows: tableRowsXml, table1Rows };
  } else {
    // DG Manifest Word Table
    tableGridXml = `
      <w:tblGrid>
        <w:gridCol w:w="3000"/>
        <w:gridCol w:w="7319"/>
      </w:tblGrid>
    `;
    const grouped = groupManifestFieldsBySection(mappedFields);
    for (const [sectionName, fields] of Object.entries(grouped)) {
      // Section Header row
      tableRowsXml += `
        <w:tr>
          <w:trPr>
            <w:cantSplit/>
          </w:trPr>
          <w:tc>
            <w:tcPr>
              <w:gridSpan w:val="2"/>
              <w:tcW w:w="10319" w:type="dxa"/>
              <w:shd w:val="clear" w:color="auto" w:fill="E2E8F0"/>
              <w:tcMar>
                <w:top w:w="80" w:type="dxa"/>
                <w:bottom w:w="80" w:type="dxa"/>
                <w:left w:w="120" w:type="dxa"/>
                <w:right w:w="120" w:type="dxa"/>
              </w:tcMar>
            </w:tcPr>
            <w:p>
              <w:pPr><w:spacing w:after="0" w:before="0"/></w:pPr>
              <w:r>
                <w:rPr><w:b/><w:sz w:val="18"/><w:color w:val="1E293B"/></w:rPr>
                <w:t>${escapeXml(sectionName.toUpperCase())}</w:t>
              </w:r>
            </w:p>
          </w:tc>
        </w:tr>
      `;

      // Field pairs
      for (const field of fields) {
        tableRowsXml += `
          <w:tr>
            <w:trPr>
              <w:cantSplit/>
            </w:trPr>
            <w:tc>
              <w:tcPr>
                <w:gridSpan w:val="2"/>
                <w:tcW w:w="10319" w:type="dxa"/>
                <w:tcBorders>
                  <w:top w:val="single" w:sz="4" w:space="0" w:color="CBD5E1"/>
                  <w:bottom w:val="single" w:sz="4" w:space="0" w:color="CBD5E1"/>
                  <w:left w:val="single" w:sz="4" w:space="0" w:color="CBD5E1"/>
                  <w:right w:val="single" w:sz="4" w:space="0" w:color="CBD5E1"/>
                </w:tcBorders>
                <w:tcMar>
                  <w:top w:w="80" w:type="dxa"/>
                  <w:bottom w:w="80" w:type="dxa"/>
                  <w:left w:w="120" w:type="dxa"/>
                  <w:right w:w="120" w:type="dxa"/>
                </w:tcMar>
              </w:tcPr>
              <w:p>
                <w:pPr><w:spacing w:after="40" w:before="0"/></w:pPr>
                <w:r>
                  <w:rPr><w:b/><w:sz w:val="16"/><w:color w:val="475569"/></w:rPr>
                  <w:t>${escapeXml(field.labelInTemplate.toUpperCase())}</w:t>
                </w:r>
              </w:p>
              <w:p>
                <w:pPr><w:spacing w:after="0" w:before="0"/></w:pPr>
                ${makeTextRuns(field.value, false, 20, '0F172A')}
              </w:p>
            </w:tc>
          </w:tr>
        `;
      }
    }
  }

  // Optional Pallet Table in Word
  let palletAnnexXml = '';
  const shouldIncludePallets = isDg ? (options.includePalletAnnex === true) : (options.includePalletAnnex !== false);
  if (shouldIncludePallets && shipment.pallets && shipment.pallets.length > 0) {
    let palletRows = '';
    for (let idx = 0; idx < shipment.pallets.length; idx++) {
      const p = shipment.pallets[idx];
      palletRows += `
        <w:tr>
          <w:tc><w:tcPr><w:tcW w:w="600" w:type="dxa"/><w:tcBorders><w:top w:val="single" w:sz="4" w:color="CBD5E1"/><w:bottom w:val="single" w:sz="4" w:color="CBD5E1"/><w:left w:val="single" w:sz="4" w:color="CBD5E1"/><w:right w:val="single" w:sz="4" w:color="CBD5E1"/></w:tcBorders></w:tcPr><w:p><w:r><w:t>${idx + 1}</w:t></w:r></w:p></w:tc>
          <w:tc><w:tcPr><w:tcW w:w="2400" w:type="dxa"/><w:tcBorders><w:top w:val="single" w:sz="4" w:color="CBD5E1"/><w:bottom w:val="single" w:sz="4" w:color="CBD5E1"/><w:left w:val="single" w:sz="4" w:color="CBD5E1"/><w:right w:val="single" w:sz="4" w:color="CBD5E1"/></w:tcBorders></w:tcPr><w:p><w:r><w:b/><w:t>${escapeXml(p.palletNumber)}</w:t></w:r></w:p></w:tc>
          <w:tc><w:tcPr><w:tcW w:w="3000" w:type="dxa"/><w:tcBorders><w:top w:val="single" w:sz="4" w:color="CBD5E1"/><w:bottom w:val="single" w:sz="4" w:color="CBD5E1"/><w:left w:val="single" w:sz="4" w:color="CBD5E1"/><w:right w:val="single" w:sz="4" w:color="CBD5E1"/></w:tcBorders></w:tcPr><w:p><w:r><w:t>${escapeXml(p.modelCode || '---')}</w:t></w:r></w:p></w:tc>
          <w:tc><w:tcPr><w:tcW w:w="1319" w:type="dxa"/><w:tcBorders><w:top w:val="single" w:sz="4" w:color="CBD5E1"/><w:bottom w:val="single" w:sz="4" w:color="CBD5E1"/><w:left w:val="single" w:sz="4" w:color="CBD5E1"/><w:right w:val="single" w:sz="4" w:color="CBD5E1"/></w:tcBorders></w:tcPr><w:p><w:pPr><w:jc w:val="right"/></w:pPr><w:r><w:t>${p.boxCount}</w:t></w:r></w:p></w:tc>
          <w:tc><w:tcPr><w:tcW w:w="1500" w:type="dxa"/><w:tcBorders><w:top w:val="single" w:sz="4" w:color="CBD5E1"/><w:bottom w:val="single" w:sz="4" w:color="CBD5E1"/><w:left w:val="single" w:sz="4" w:color="CBD5E1"/><w:right w:val="single" w:sz="4" w:color="CBD5E1"/></w:tcBorders></w:tcPr><w:p><w:pPr><w:jc w:val="right"/></w:pPr><w:r><w:t>${p.netWeightKg.toFixed(2)}</w:t></w:r></w:p></w:tc>
          <w:tc><w:tcPr><w:tcW w:w="1500" w:type="dxa"/><w:tcBorders><w:top w:val="single" w:sz="4" w:color="CBD5E1"/><w:bottom w:val="single" w:sz="4" w:color="CBD5E1"/><w:left w:val="single" w:sz="4" w:color="CBD5E1"/><w:right w:val="single" w:sz="4" w:color="CBD5E1"/></w:tcBorders></w:tcPr><w:p><w:pPr><w:jc w:val="right"/></w:pPr><w:r><w:t>${p.grossWeightKg.toFixed(2)}</w:t></w:r></w:p></w:tc>
        </w:tr>
      `;
    }

    palletAnnexXml = `
      <w:p><w:pPr><w:spacing w:before="240" w:after="120"/></w:pPr><w:r><w:rPr><w:b/><w:sz w:val="22"/></w:rPr><w:t>ANNEX: PALLET-LEVEL PACKAGING &amp; WEIGHT BREAKDOWN</w:t></w:r></w:p>
      <w:tbl>
        <w:tblPr>
          <w:tblW w:w="10319" w:type="dxa"/>
          <w:tblBorders>
            <w:top w:val="single" w:sz="4" w:color="CBD5E1"/>
            <w:bottom w:val="single" w:sz="4" w:color="CBD5E1"/>
            <w:left w:val="single" w:sz="4" w:color="CBD5E1"/>
            <w:right w:val="single" w:sz="4" w:color="CBD5E1"/>
            <w:insideH w:val="single" w:sz="4" w:color="CBD5E1"/>
            <w:insideV w:val="single" w:sz="4" w:color="CBD5E1"/>
          </w:tblBorders>
        </w:tblPr>
        <w:tblGrid>
          <w:gridCol w:w="600"/>
          <w:gridCol w:w="2400"/>
          <w:gridCol w:w="3000"/>
          <w:gridCol w:w="1319"/>
          <w:gridCol w:w="1500"/>
          <w:gridCol w:w="1500"/>
        </w:tblGrid>
        <w:tr>
          <w:trPr><w:tblHeader/></w:trPr>
          <w:tc><w:tcPr><w:tcW w:w="600" w:type="dxa"/><w:shd w:val="clear" w:color="auto" w:fill="F1F5F9"/></w:tcPr><w:p><w:r><w:rPr><w:b/><w:sz w:val="16"/></w:rPr><w:t>#</w:t></w:r></w:p></w:tc>
          <w:tc><w:tcPr><w:tcW w:w="2400" w:type="dxa"/><w:shd w:val="clear" w:color="auto" w:fill="F1F5F9"/></w:tcPr><w:p><w:r><w:rPr><w:b/><w:sz w:val="16"/></w:rPr><w:t>PALLET NO.</w:t></w:r></w:p></w:tc>
          <w:tc><w:tcPr><w:tcW w:w="3000" w:type="dxa"/><w:shd w:val="clear" w:color="auto" w:fill="F1F5F9"/></w:tcPr><w:p><w:r><w:rPr><w:b/><w:sz w:val="16"/></w:rPr><w:t>MODEL / DESCRIPTION</w:t></w:r></w:p></w:tc>
          <w:tc><w:tcPr><w:tcW w:w="1319" w:type="dxa"/><w:shd w:val="clear" w:color="auto" w:fill="F1F5F9"/></w:tcPr><w:p><w:pPr><w:jc w:val="right"/></w:pPr><w:r><w:rPr><w:b/><w:sz w:val="16"/></w:rPr><w:t>BOXES</w:t></w:r></w:p></w:tc>
          <w:tc><w:tcPr><w:tcW w:w="1500" w:type="dxa"/><w:shd w:val="clear" w:color="auto" w:fill="F1F5F9"/></w:tcPr><w:p><w:pPr><w:jc w:val="right"/></w:pPr><w:r><w:rPr><w:b/><w:sz w:val="16"/></w:rPr><w:t>NET WT (KG)</w:t></w:r></w:p></w:tc>
          <w:tc><w:tcPr><w:tcW w:w="1500" w:type="dxa"/><w:shd w:val="clear" w:color="auto" w:fill="F1F5F9"/></w:tcPr><w:p><w:pPr><w:jc w:val="right"/></w:pPr><w:r><w:rPr><w:b/><w:sz w:val="16"/></w:rPr><w:t>GROSS WT (KG)</w:t></w:r></w:p></w:tc>
        </w:tr>
        ${palletRows}
      </w:tbl>
    `;
  }

  let docTitle = isDg ? 'MULTIMODAL DANGEROUS GOODS DECLARATION' : 'BILL OF LADING FOR OCEAN TRANSPORT';
  if (isDg) {
    if (tmplId === 'KMTC_DG' || tmplId === 'CMA_CGM_DG') {
      docTitle = 'IMO DANGEROUS GOODS DECLARATION';
    } else if (tmplId !== 'COMMON_DG') {
      docTitle = 'MULTIMODAL DANGEROUS GOODS FORM';
    }
  }
  const refCode = shipment.bookingNumber || shipment.invoiceNumbers?.[0] || shipment.shipperReference || 'DRAFT';

  const blTable0Rows = !isDg && typeof tableRowsXml === 'object' && tableRowsXml !== null ? (tableRowsXml as any).table0Rows : tableRowsXml;
  const blTable1Rows = !isDg && typeof tableRowsXml === 'object' && tableRowsXml !== null ? (tableRowsXml as any).table1Rows : '';

  const documentXml = !isDg ? `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:body>
    <w:tbl>
      <w:tblPr>
        <w:tblW w:w="10319" w:type="dxa"/>
        <w:tblBorders>
          <w:top w:val="single" w:sz="8" w:space="0" w:color="000000"/>
          <w:bottom w:val="single" w:sz="8" w:space="0" w:color="000000"/>
          <w:left w:val="single" w:sz="8" w:space="0" w:color="000000"/>
          <w:right w:val="single" w:sz="8" w:space="0" w:color="000000"/>
          <w:insideH w:val="single" w:sz="6" w:space="0" w:color="000000"/>
          <w:insideV w:val="single" w:sz="6" w:space="0" w:color="000000"/>
        </w:tblBorders>
      </w:tblPr>
      ${tableGridXml}
      ${blTable0Rows}
    </w:tbl>
    <w:p>
      <w:pPr><w:spacing w:before="120" w:after="120"/></w:pPr>
    </w:p>
    <w:tbl>
      <w:tblPr>
        <w:tblW w:w="10378" w:type="dxa"/>
        <w:tblBorders>
          <w:top w:val="single" w:sz="4" w:space="0" w:color="000000"/>
          <w:bottom w:val="single" w:sz="4" w:space="0" w:color="000000"/>
          <w:left w:val="single" w:sz="4" w:space="0" w:color="000000"/>
          <w:right w:val="single" w:sz="4" w:space="0" w:color="000000"/>
          <w:insideH w:val="single" w:sz="4" w:space="0" w:color="CBD5E1"/>
          <w:insideV w:val="single" w:sz="4" w:space="0" w:color="CBD5E1"/>
        </w:tblBorders>
      </w:tblPr>
      <w:tblGrid>
        <w:gridCol w:w="3568"/>
        <w:gridCol w:w="1892"/>
        <w:gridCol w:w="1892"/>
        <w:gridCol w:w="1532"/>
        <w:gridCol w:w="1494"/>
      </w:tblGrid>
      ${blTable1Rows}
    </w:tbl>
    ${palletAnnexXml}
    <w:sectPr>
      <w:pgSz w:w="11906" w:h="16838"/>
      <w:pgMar w:top="720" w:right="720" w:bottom="720" w:left="720"/>
    </w:sectPr>
  </w:body>
</w:document>` : `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:body>
    <w:p>
      <w:pPr>
        <w:jc w:val="center"/>
        <w:spacing w:after="60"/>
      </w:pPr>
      <w:r>
        <w:rPr><w:b/><w:sz w:val="28"/><w:color w:val="0F172A"/></w:rPr>
        <w:t>${escapeXml(docTitle)}</w:t>
      </w:r>
    </w:p>
    <w:p>
      <w:pPr><w:jc w:val="center"/><w:spacing w:after="160"/></w:pPr>
      <w:r>
        <w:rPr><w:sz w:val="18"/><w:color w:val="64748B"/></w:rPr>
        <w:t>${escapeXml(format.formatName)} - REF: ${escapeXml(refCode)}</w:t>
      </w:r>
    </w:p>
    <w:tbl>
      <w:tblPr>
        <w:tblW w:w="10319" w:type="dxa"/>
        <w:tblBorders>
          <w:top w:val="single" w:sz="6" w:space="0" w:color="0F172A"/>
          <w:bottom w:val="single" w:sz="6" w:space="0" w:color="0F172A"/>
          <w:left w:val="single" w:sz="6" w:space="0" w:color="0F172A"/>
          <w:right w:val="single" w:sz="6" w:space="0" w:color="0F172A"/>
          <w:insideH w:val="single" w:sz="4" w:space="0" w:color="CBD5E1"/>
          <w:insideV w:val="none"/>
        </w:tblBorders>
      </w:tblPr>
      ${tableGridXml}
      ${tableRowsXml}
    </w:tbl>
    ${palletAnnexXml}
    <w:sectPr>
      <w:pgSz w:w="11906" w:h="16838"/>
      <w:pgMar w:top="720" w:right="720" w:bottom="720" w:left="720"/>
    </w:sectPr>
  </w:body>
</w:document>`;
  zip.file('word/document.xml', documentXml);

  return await zip.generateAsync({ type: 'blob', mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' });
}

/**
 * Downloads an editable Microsoft Word .docx file
 */
export async function downloadManifestDocx(
  shipment: ExtractedShipmentJSON,
  format: FormatSchemaJSON,
  mappedFields: MappedManifestField[],
  options: ManifestExportOptions = {}
): Promise<void> {
  const isExcel = format.documentType === 'DG' && (format.formatId === 'KMTC_DG' || format.formatId === 'CMA_CGM_DG');
  const blob = await exportManifestToDocx(shipment, format, mappedFields, options);
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  const ext = isExcel ? 'xlsx' : 'docx';
  const docSlug = format.documentType === 'DG' ? 'DG_Manifest' : 'BL_Draft';
  const refCode = shipment.bookingNumber || shipment.invoiceNumbers?.[0] || 'Shipment';
  const cleanContainerNo = shipment.containerNumber?.trim() || '';
  const hasSingleContainerSlug =
    format.documentType === 'DG' &&
    Boolean(cleanContainerNo) &&
    !cleanContainerNo.includes(',') &&
    !/^Container\s+\d+$/i.test(cleanContainerNo);
  const contSuffix = hasSingleContainerSlug
    ? `_${cleanContainerNo.replace(/[^a-zA-Z0-9_-]/g, '_')}`
    : '';
  a.download = `${docSlug}_${refCode.replace(/[^a-zA-Z0-9_-]/g, '_')}${contSuffix}.${ext}`;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
}

/**
 * Downloads a complete bundle (.zip) containing .docx, .html, and .json for both DG and BL manifests
 */
export async function downloadCompleteShipmentPackage(
  shipment: ExtractedShipmentJSON,
  dgFormat: FormatSchemaJSON,
  mappedDgFields: MappedManifestField[],
  blFormat: FormatSchemaJSON,
  mappedBlFields: MappedManifestField[],
  options: ManifestExportOptions = {}
): Promise<void> {
  const zip = new JSZip();
  const refCode = (shipment.bookingNumber || shipment.invoiceNumbers?.[0] || 'DRAFT').replace(/[^a-zA-Z0-9_-]/g, '_');

  // 1. DG Manifests
  const dgHtml = generateManifestHtml(shipment, dgFormat, mappedDgFields, options);
  const dgDocxBlob = await exportManifestToDocx(shipment, dgFormat, mappedDgFields, options);
  const dgJson = JSON.stringify(mappedDgFields, null, 2);
  const isExcel = dgFormat.formatId === 'KMTC_DG' || dgFormat.formatId === 'CMA_CGM_DG';
  const dgDocxExt = isExcel ? 'xlsx' : 'docx';

  zip.file(`DG_Manifest_${refCode}.html`, dgHtml);
  zip.file(`DG_Declaration_${refCode}.${dgDocxExt}`, dgDocxBlob);
  zip.file(`DG_Manifest_${refCode}.json`, dgJson);

  // 2. BL Manifests
  const blHtml = generateManifestHtml(shipment, blFormat, mappedBlFields, options);
  const blDocxBlob = await exportManifestToDocx(shipment, blFormat, mappedBlFields, options);
  const blJson = JSON.stringify(mappedBlFields, null, 2);

  zip.file(`BL_Draft_${refCode}.html`, blHtml);
  zip.file(`BL_Draft_${refCode}.docx`, blDocxBlob);
  zip.file(`BL_Manifest_${refCode}.json`, blJson);

  // 3. Raw Universal Shipment JSON
  zip.file(`ExtractedShipmentJSON_${refCode}.json`, JSON.stringify(shipment, null, 2));

  const zipBlob = await zip.generateAsync({ type: 'blob' });
  const filename = `Shipment_Documentation_Package_${refCode}_${Date.now()}.zip`;

  const url = URL.createObjectURL(zipBlob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
}

