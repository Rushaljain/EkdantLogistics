import type { ExtractedShipmentJSON, FormatSchemaJSON, MappedManifestField } from '../types/index.ts';
import { deduplicateMultiLineText } from './manifestMatcher.ts';
import {
  normalizeShippingMarksWithPalletRanges,
  sanitizeDgCargoOverride,
  sanitizeLegacyDeclarant,
  sanitizeLegacyEmergencyPhone
} from './manifestKeywordReference.ts';
import { buildStandardBlCargoDescription } from './containerPlanHelpers.ts';
import {
  type DgTemplateId,
  DG_TEMPLATE_DEFINITIONS,
  buildTemplateCargoBlock,
  detectRecommendedDgTemplate
} from './dgTemplates.ts';
import { COMPANY_DEFAULTS } from '../config/companyDefaults.ts';
import {
  type ManifestExportOptions,
  buildCleanPartyBlock,
  escapeHtml,
  normalizeDgPlaceDate,
  findFieldValue,
  formatWeightWithKgs
} from './exportHelpers.ts';

export type { ManifestExportOptions };
export function generateManifestHtml(
  shipment: ExtractedShipmentJSON,
  format: FormatSchemaJSON,
  mappedFields: MappedManifestField[],
  options: ManifestExportOptions = {}
): string {
  const isDg = format.documentType === 'DG';
  const includePallets = isDg
    ? (options.includePalletAnnex === true && Boolean(shipment.pallets && shipment.pallets.length > 0))
    : (options.includePalletAnnex !== false && Boolean(shipment.pallets && shipment.pallets.length > 0));

  const refCode = shipment.bookingNumber ||
    (shipment.invoiceNumbers && shipment.invoiceNumbers[0]) ||
    shipment.shipperReference ||
    'DRAFT';

  if (isDg) {
    return generateDgManifestHtml(shipment, format, mappedFields, refCode, includePallets);
  } else {
    return generateBlManifestHtml(shipment, format, mappedFields, refCode, includePallets);
  }
}

/**
 * Renders authentic SOLAS 74 / MARPOL 73/78 Multimodal Dangerous Goods Declaration (Boxes 1–22 Grid)
 */
function generateDgManifestHtml(
  shipment: ExtractedShipmentJSON,
  format: FormatSchemaJSON,
  mappedFields: MappedManifestField[],
  refCode: string,
  includePallets: boolean
): string {
  // Resolve Template ID
  const tmplId: DgTemplateId = (
    format?.formatId && format.formatId in DG_TEMPLATE_DEFINITIONS
      ? format.formatId
      : detectRecommendedDgTemplate(shipment.carrierName)
  ) as DgTemplateId;

  const isKmtc = tmplId === 'KMTC_DG';
  const isCmaCgm = tmplId === 'CMA_CGM_DG';
  const isAnlHaz = isKmtc || isCmaCgm;
  const isNomination = tmplId === 'NOMINATION_DG';
  const isVstar = tmplId === 'VSTAR_DG';
  const isOneLine = tmplId === 'ONE_LINE_DG';
  const isMscLine = tmplId === 'MSC_LINE_DG';
  const isDiamond = tmplId === 'DIAMOND_MARITIME_DG';

  // Field Value Lookups
  const val = (pred: (id: string, label: string) => boolean) => findFieldValue(mappedFields, pred);

  const box1Shipper = val((id, lbl) => id.includes('box_1') || lbl.includes('shipper') || lbl.includes('consignor')) ||
    buildCleanPartyBlock(shipment.shipperName, shipment.shipperAddress, [
      shipment.shipperIec ? `IEC: ${shipment.shipperIec}` : '',
      shipment.shipperGstin ? `GSTIN: ${shipment.shipperGstin}` : ''
    ]);
  
  const rawBooking = shipment.bookingNumber || shipment.invoiceNumbers?.join(', ') || '';
  let box2TransportDoc = val((id, lbl) => id.includes('box_2') || lbl.includes('transport document')) || rawBooking;
  if (box2TransportDoc && (isOneLine || isMscLine) && !box2TransportDoc.startsWith('BKG.NO.:')) {
    box2TransportDoc = `BKG.NO.: ${box2TransportDoc}`;
  } else if (box2TransportDoc && isDiamond && !box2TransportDoc.startsWith('BOOKING NO:')) {
    box2TransportDoc = `BOOKING NO: ${box2TransportDoc}`;
  }

  const box3Page = val((id, lbl) => id.includes('box_3') || lbl.includes('page of page') || id.includes('page')) || (isOneLine || isMscLine ? '3 Page of Page' : '1 OF 1');
  const box4ShipperRef = ''; // Kept blank always as per client requirement
  const box5ForwarderRef = ''; // Kept blank always as per client requirement
  const box6Consignee = val((id, lbl) => id.includes('box_6') || lbl.includes('consignee')) ||
    buildCleanPartyBlock(shipment.consigneeName, shipment.consigneeAddress);
  const defaultCarrier = isCmaCgm ? 'CMA-CGM AGENCIES INDIA PVT.LTD.' : (isKmtc ? 'KOREA MARINE TRANSPORT CO. LTD.' : '');
  const box7Carrier = val((id, lbl) => id.includes('box_7') || lbl.includes('carrier')) || shipment.carrierName || defaultCarrier;

  const box10VesselVoyage = val((id, lbl) => id.includes('box_10') || lbl.includes('vessel')) || (shipment.vesselName ? (shipment.voyageNumber ? `${shipment.vesselName} / ${shipment.voyageNumber}` : shipment.vesselName) : '');
  const box11Pol = val((id, lbl) => id.includes('box_11') || lbl.includes('port of loading')) || shipment.portOfLoading || '';
  const box12Pod = val((id, lbl) => id.includes('box_12') || lbl.includes('port of discharge')) || shipment.portOfDischarge || '';
  const box13Dest = val((id, lbl) => id.includes('box_13') || lbl.includes('destination')) || shipment.finalDestination || shipment.portOfDischarge || '';

  const generatedBox14 = buildTemplateCargoBlock(tmplId, shipment);
  const rawBox14Override = val((id) => id.includes('box_14'));
  const box14CargoBlock = sanitizeDgCargoOverride(rawBox14Override, generatedBox14);

  const box16Gross = formatWeightWithKgs(val((id, lbl) => id.includes('box_16') || lbl.includes('gross mass')), shipment.grossWeightKg);
  const box17Net = formatWeightWithKgs(val((id, lbl) => id.includes('box_17') || lbl.includes('net mass')), shipment.netWeightKg);
  const box18Cube = ''; // Kept blank always as per client requirement

  const box19Tare = val((id, lbl) => id.includes('box_18_tare') || id.includes('box_19_tare') || lbl.includes('tare mass')) || (shipment.tareWeightKg > 0 ? `${shipment.tareWeightKg.toLocaleString()} KGS` : '2,150 KGS');
  const calculatedVgm = (shipment.grossWeightKg || 0) + (shipment.tareWeightKg || 2150);
  const box19Vgm = val((id, lbl) => id.includes('box_19_total_gross') || id.includes('box_19_vgm') || lbl.includes('incl. tare') || lbl.includes('vgm')) ||
    (calculatedVgm > 0 ? `${calculatedVgm.toLocaleString()} KGS` : '');

  const box17CntrType = isOneLine || isMscLine ? "1x20'" : (isDiamond ? "01X20 GP" : (isNomination || isVstar ? "20 GP" : (shipment.containerType || "20' GP")));

  const rawDecl20 = val((id, lbl) => id.includes('box_20') || lbl.includes('container / vehicle packing certificate')) || shipment.dgDeclarantName || COMPANY_DEFAULTS.declarantName;
  const box20Declarant = (!rawDecl20 || /exide/i.test(rawDecl20) || rawDecl20 === shipment.shipperName)
    ? COMPANY_DEFAULTS.declarantName
    : sanitizeLegacyDeclarant(rawDecl20, COMPANY_DEFAULTS.declarantName);
  const rawEmergency21 = val((id, lbl) => id.includes('box_9') || id.includes('box_21') || lbl.includes('emergency')) || shipment.emergencyContactPhone || '';
  const box21Emergency = /9830/i.test(rawEmergency21)
    ? rawEmergency21.replace(/9830\d{6}/g, COMPANY_DEFAULTS.emergencyContactPhone)
    : sanitizeLegacyEmergencyPhone(rawEmergency21);
  const rawDecl22 = val((id, lbl) => (id.includes('box_22') || lbl.includes("shipper's declaration") || lbl.includes('shipper declaration')) && !id.includes('place_date') && !lbl.includes('place')) ||
    (shipment.dgDeclarantName || COMPANY_DEFAULTS.declarantName);
  const box22ShipperDecl = (!rawDecl22 || /exide/i.test(rawDecl22) || rawDecl22 === shipment.shipperName)
    ? COMPANY_DEFAULTS.declarantName
    : sanitizeLegacyDeclarant(rawDecl22, COMPANY_DEFAULTS.declarantName);

  if (isAnlHaz) {
    return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <title>IMO DANGEROUS GOODS DECLARATION - ${escapeHtml(refCode)}</title>
  <style>
    @page { size: A4 portrait; margin: 6mm 8mm; }
    * { box-sizing: border-box; -webkit-print-color-adjust: exact; print-color-adjust: exact; }
    body { font-family: "Helvetica Neue", Arial, sans-serif; margin: 0; padding: 6px; color: #000000; background: #ffffff; font-size: 8px; line-height: 1.2; }
    .dg-form-container { width: 100%; max-width: 800px; margin: 0 auto; border: 1.5px solid #000; background: #fff; page-break-inside: avoid; }
    .table-layout { width: 100%; border-collapse: collapse; table-layout: fixed; }
    .table-layout td, .table-layout th { border: 1px solid #000; padding: 3px 5px; vertical-align: top; word-wrap: break-word; }
    .box-num { font-size: 7px; font-weight: 800; text-transform: uppercase; color: #111; display: block; margin-bottom: 1.5px; }
    .box-val { font-size: 8px; font-weight: 600; white-space: pre-wrap; color: #000; }
    .box-val-bold { font-weight: 700; }
    .legal-text { font-size: 6.5px; line-height: 1.15; color: #222; margin-top: 2px; }
    .header-title-box { background: #f8fafc; text-align: center; border-bottom: 1.5px solid #000; padding: 4px; }
    .header-title-box h1 { margin: 0; font-size: 11.5px; font-weight: 900; letter-spacing: 0.6px; }
    .header-title-box .sub { font-size: 7px; font-weight: bold; color: #334155; margin-top: 1px; }
    .center-col { text-align: center; }
    .right-col { text-align: right; }
    .annex-section { margin-top: 14px; border-top: 2px solid #000; padding-top: 8px; }
    .annex-title { font-size: 10.5px; font-weight: 800; text-transform: uppercase; margin: 0 0 6px 0; }
    .annex-table { width: 100%; border-collapse: collapse; font-size: 8.5px; }
    .annex-table th { background: #f1f5f9; border: 1px solid #000; padding: 3px; text-align: left; font-size: 7.5px; }
    .annex-table td { border: 1px solid #000; padding: 2px 4px; }
    @media print { body { padding: 0; } .dg-form-container { border: 1.5px solid #000; } }
  </style>
</head>
<body>
  <div class="dg-form-container">
    <div class="header-title-box">
      <h1>IMO DANGEROUS GOODS DECLARATION</h1>
      <div class="sub">This form meets the requirements of SOLAS 74 chapter VII, regulation 5 MARPOL 73/78 Annex III, regulation 4 and the IMDG Code, General Introduction, section 9.</div>
    </div>

    <!-- Upper Grid: Shipper/Consignee Left | References Right -->
    <table class="table-layout">
      <tr>
        <td style="width: 50%; vertical-align: top;">
          <span class="box-num">SHIPPER :-</span>
          <div class="box-val">${escapeHtml(box1Shipper)}</div>
          <div style="margin-top: 8px;">
            <span class="box-num">Consignee :-</span>
            <div class="box-val">${escapeHtml(box6Consignee)}</div>
          </div>
        </td>
        <td style="width: 50%; vertical-align: top; padding: 0;">
          <table class="table-layout">
            <tr>
              <td>
                <span class="box-num">Reference Number(s)</span>
                <div class="box-val box-val-bold">${escapeHtml(box4ShipperRef || '---')}</div>
              </td>
            </tr>
            <tr>
              <td>
                <span class="box-num">24 HRS Emergency Contact Telephone Number: (with Country code / Area code / telephone no)</span>
                <div class="box-val" style="color: #b91c1c; font-weight: 700;">${escapeHtml(box21Emergency || '---')}</div>
              </td>
            </tr>
            <tr>
              <td>
                <span class="box-num">Carrier</span>
                <div class="box-val">${escapeHtml(box7Carrier || 'KOREA MARINE TRANSPORT CO. LTD.')}</div>
              </td>
            </tr>
            <tr>
              <td>
                <span class="box-num">Carrier's Booking Number:</span>
                <div class="box-val box-val-bold">${escapeHtml(box2TransportDoc || '---')}</div>
              </td>
            </tr>
          </table>
        </td>
      </tr>
    </table>

    <!-- Middle Grid: Container Packing Declaration Left | Signatory Right -->
    <table class="table-layout" style="border-top: none;">
      <tr>
        <td style="width: 50%; background: #fafafa;">
          <span class="box-num">Container Packing Certificate / Vehicle Declaration</span>
          <div style="font-weight: 800; font-size: 7.5px; margin: 2px 0;">CONTAINER PACKING DECLARATION</div>
          <div class="legal-text">
            It is hereby declared that the packing of the container has been carried out in accordance with the General Introduction, IMDG Code, paragraph 5.4.2.1
          </div>
        </td>
        <td style="width: 50%; padding: 0;">
          <table class="table-layout">
            <tr>
              <td colspan="2">
                <span class="box-num">Name/Status, Company/Organization of Signatory</span>
                <div class="box-val">${escapeHtml(box20Declarant || 'AUTHORIZED SIGNATORY')}</div>
              </td>
            </tr>
            <tr>
              <td style="width: 50%;">
                <span class="box-num">Place and Date</span>
                <div class="box-val">${escapeHtml(normalizeDgPlaceDate(val((id, lbl) => id.includes('place_date') || lbl.includes('place and date')) || shipment.dgDeclarationPlaceAndDate))}</div>
              </td>
              <td style="width: 50%;">
                <span class="box-num">Signature on Behalf of Packer</span>
                <div style="height: 14px; border-bottom: 1px dotted #94a3b8;"></div>
              </td>
            </tr>
          </table>
        </td>
      </tr>
    </table>

    <!-- Routing Strip -->
    <table class="table-layout" style="border-top: none; background: #f8fafc;">
      <tr>
        <td style="width: 25%;">
          <span class="box-num">Ship's Name and Voyage No.</span>
          <div class="box-val box-val-bold">${escapeHtml(box10VesselVoyage || '---')}</div>
        </td>
        <td style="width: 25%;">
          <span class="box-num">Port of Loading</span>
          <div class="box-val">${escapeHtml(box11Pol || '---')}</div>
        </td>
        <td style="width: 25%;">
          <span class="box-num">Container Number(s)</span>
          <div class="box-val box-val-bold">${escapeHtml(shipment.containerNumber || '---')}</div>
        </td>
        <td style="width: 25%;">
          <span class="box-num">SEAL NO:</span>
          <div class="box-val">${escapeHtml(shipment.sealNumber || '---')}</div>
        </td>
      </tr>
      <tr>
        <td colspan="2">
          <span class="box-num">Port of Unloading</span>
          <div class="box-val">${escapeHtml(box12Pod || '---')}</div>
        </td>
        <td colspan="2">
          <span class="box-num">Final Place of Delivery</span>
          <div class="box-val">${escapeHtml(box13Dest || '---')}</div>
        </td>
      </tr>
    </table>

    <!-- 3-Column Cargo Table -->
    <table class="table-layout" style="border-top: none;">
      <tr style="background: #f1f5f9;">
        <th style="width: 25%;"><span class="box-num">Qty., Type, and Kind of Packages</span></th>
        <th style="width: 50%;"><span class="box-num">Description (Proper Shipping Name, Class, UN, Packing Group)</span></th>
        <th style="width: 25%;" class="right-col"><span class="box-num">Gross &amp; Net Weights</span></th>
      </tr>
      <tr>
        <td style="font-family: monospace; font-size: 7.5px;">
          <div style="font-weight: bold;">NO OF PACKAGES</div>
          <div>OUTER PACKAGES :- ${shipment.totalPallets || shipment.pallets?.length || 0} PALLETS</div>
          <div>INNER PACKING :- ${shipment.totalBoxes || shipment.totalPackages || 0} BOXES</div>
        </td>
        <td style="font-family: monospace; font-size: 7.5px; line-height: 1.25;">
          <div class="box-val">${escapeHtml(box14CargoBlock)}</div>
        </td>
        <td class="right-col" style="font-family: monospace; font-size: 7.5px;">
          <div style="font-weight: bold;">GR WT : ${escapeHtml(box16Gross || '---')}</div>
          <div style="font-weight: bold; margin-top: 4px;">NT WT : ${escapeHtml(box17Net || '---')}</div>
          <div style="margin-top: 8px; padding-top: 4px; border-top: 1px dotted #94a3b8; color: #047857; font-weight: bold;">
            VGM: ${escapeHtml(box19Vgm || '---')}
          </div>
        </td>
      </tr>
    </table>

    <!-- Bottom Shipper's Declaration -->
    <table class="table-layout" style="border-top: none;">
      <tr>
        <td style="width: 50%; background: #fafafa;">
          <span class="box-num">SHIPPER'S DECLARATION</span>
          <div class="legal-text">
            It is hereby declared that the contents of this consignment are fully and accurately described above by the proper shipping name(s), and are classified, packaged, marked and labeled/placarded, and are in all respects in proper condition for transport according to the applicable international and national government regulations.
          </div>
        </td>
        <td style="width: 50%; padding: 0;">
          <table class="table-layout">
            <tr>
              <td colspan="2">
                <span class="box-num">Name/Status, Company/Organization of Signatory</span>
                <div class="box-val">${escapeHtml(box22ShipperDecl || shipment.dgDeclarantName || 'AUTHORIZED SIGNATORY')}</div>
              </td>
            </tr>
            <tr>
              <td style="width: 50%;">
                <span class="box-num">Place and Date</span>
                <div class="box-val">${escapeHtml(normalizeDgPlaceDate(val((id, lbl) => id.includes('place_date') || lbl.includes('place and date')) || shipment.dgDeclarationPlaceAndDate))}</div>
              </td>
              <td style="width: 50%;">
                <span class="box-num">Signature on Behalf of Shipper</span>
                <div style="height: 14px; border-bottom: 1px dotted #94a3b8;"></div>
              </td>
            </tr>
          </table>
        </td>
      </tr>
    </table>
  </div>

  ${includePallets ? renderPalletAnnexHtml(shipment) : ''}
</body>
</html>`;
  }

  // Standard IMO 22-Box Templates (COMMON, NOMINATION, VSTAR, ONE LINE, MSC LINE, DIAMOND MARITIME)
  const docHeaderTitle = tmplId === 'COMMON_DG'
    ? 'MULTIMODAL DANGEROUS GOODS DECLARATION'
    : 'MULTIMODAL DANGEROUS GOODS FORM';
  const docHeaderSub = tmplId === 'COMMON_DG'
    ? 'This form meets the requirements of SOLAS 74, Chapter VII, Regulation 5.4 and MARPOL 73/78, Annex III, Regulation 4'
    : 'This form may be used as a dangerous goods declaration as it meets the requirements of Solas 74,chapter VII, regulation 5; MARPOL 73/78, Annex III, regulation 4.';
  const box1Label = isDiamond
    ? '1 SHIPPER/CONSIGNOR/SENDER (FULL STYLE ADDRESS IS MANDATORY)'
    : '1. Shipper / Consignor / Sender';

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <title>${escapeHtml(docHeaderTitle)} - ${escapeHtml(refCode)}</title>
  <style>
    @page { size: A4 portrait; margin: 6mm 8mm; }
    * { box-sizing: border-box; -webkit-print-color-adjust: exact; print-color-adjust: exact; }
    body { font-family: "Helvetica Neue", Arial, sans-serif; margin: 0; padding: 6px; color: #000000; background: #ffffff; font-size: 8px; line-height: 1.2; }
    .dg-form-container { width: 100%; max-width: 800px; margin: 0 auto; border: 1.5px solid #000; background: #fff; page-break-inside: avoid; }
    .table-layout { width: 100%; border-collapse: collapse; table-layout: fixed; }
    .table-layout td, .table-layout th { border: 1px solid #000; padding: 3px 5px; vertical-align: top; word-wrap: break-word; }
    .box-num { font-size: 7px; font-weight: 800; text-transform: uppercase; color: #111; display: block; margin-bottom: 1.5px; }
    .box-val { font-size: 8px; font-weight: 600; white-space: pre-wrap; color: #000; }
    .box-val-bold { font-weight: 700; }
    .legal-text { font-size: 6.5px; line-height: 1.15; color: #222; margin-top: 2px; }
    .header-title-box { background: #f8fafc; text-align: center; border-bottom: 1.5px solid #000; padding: 4px; }
    .header-title-box h1 { margin: 0; font-size: 11.5px; font-weight: 900; letter-spacing: 0.6px; }
    .header-title-box .sub { font-size: 7px; font-weight: bold; color: #334155; margin-top: 1px; }
    .center-col { text-align: center; }
    .right-col { text-align: right; }
    .annex-section { margin-top: 14px; border-top: 2px solid #000; padding-top: 8px; }
    .annex-title { font-size: 10.5px; font-weight: 800; text-transform: uppercase; margin: 0 0 6px 0; }
    .annex-table { width: 100%; border-collapse: collapse; font-size: 8.5px; }
    .annex-table th { background: #f1f5f9; border: 1px solid #000; padding: 3px; text-align: left; font-size: 7.5px; }
    .annex-table td { border: 1px solid #000; padding: 2px 4px; }
    @media print { body { padding: 0; } .dg-form-container { border: 1.5px solid #000; } }
  </style>
</head>
<body>
  <div class="dg-form-container">
    <div class="header-title-box">
      <h1>${escapeHtml(docHeaderTitle)}</h1>
      <div class="sub">${escapeHtml(docHeaderSub)}</div>
    </div>

    <!-- Top Half (50% Left / 50% Right Columns) -->
    <table class="table-layout">
      <tr>
        <!-- Left Column (50%) -->
        <td style="width: 50%; padding: 0; vertical-align: top; border: none;">
          <table class="table-layout" style="height: 100%;">
            <tr>
              <td style="height: 65px;">
                <span class="box-num">${escapeHtml(box1Label)}</span>
                <div class="box-val">${escapeHtml(box1Shipper)}</div>
              </td>
            </tr>
            <tr>
              <td style="height: 55px;">
                <span class="box-num">6. Consignee</span>
                <div class="box-val">${escapeHtml(box6Consignee)}</div>
              </td>
            </tr>
            <tr>
              <td>
                <span class="box-num">7. Carrier</span>
                <div class="box-val">${escapeHtml(box7Carrier || '---')}</div>
              </td>
            </tr>
            <tr>
              <td>
                <span class="box-num">8. This shipment is within the limitations prescribed for:</span>
                <div class="box-val" style="font-size: 7px; font-weight: bold; color: #1e293b;">
                  [ PASSENGER AND CARGO AIRCRAFT &nbsp;&bull;&nbsp; CARGO AIRCRAFT ONLY ]
                </div>
              </td>
            </tr>
            <tr>
              <td style="padding: 0;">
                <table class="table-layout">
                  <tr>
                    <td style="width: 50%; border-top: none; border-left: none; border-bottom: none;">
                      <span class="box-num">10. Vessel and voy</span>
                      <div class="box-val box-val-bold">${escapeHtml(box10VesselVoyage || '---')}</div>
                    </td>
                    <td style="width: 50%; border-top: none; border-right: none; border-bottom: none;">
                      <span class="box-num">11. Port of loading</span>
                      <div class="box-val">${escapeHtml(box11Pol || '---')}</div>
                    </td>
                  </tr>
                </table>
                ${(isOneLine || isMscLine) ? `
                <div style="background: #fff1f2; color: #9f1239; font-weight: bold; padding: 2.5px 5px; border-top: 1px solid #000; font-size: 7px;">
                  EMERGENCY CONTACT NUMBER : ${escapeHtml(box21Emergency || '---')}
                </div>
                ` : ''}
              </td>
            </tr>
            <tr>
              <td style="padding: 0;">
                <table class="table-layout">
                  <tr>
                    <td style="width: 50%; border-top: none; border-left: none; border-bottom: none;">
                      <span class="box-num">12. Port of discharge</span>
                      <div class="box-val">${escapeHtml(box12Pod || '---')}</div>
                    </td>
                    <td style="width: 50%; border-top: none; border-right: none; border-bottom: none;">
                      <span class="box-num">13. Destination</span>
                      <div class="box-val">${escapeHtml(box13Dest || '---')}</div>
                    </td>
                  </tr>
                </table>
              </td>
            </tr>
          </table>
        </td>

        <!-- Right Column (50%) -->
        <td style="width: 50%; padding: 0; vertical-align: top; border: none; border-left: 1px solid #000;">
          <table class="table-layout" style="height: 100%;">
            <tr>
              <td>
                <span class="box-num">2. Transport Document Number</span>
                <div class="box-val box-val-bold">${escapeHtml(box2TransportDoc || '---')}</div>
              </td>
            </tr>
            ${isMscLine ? `
            <tr>
              <td style="padding: 0;">
                <table class="table-layout">
                  <tr>
                    <td style="width: 33%; border-top: none; border-left: none; border-bottom: none;">
                      <span class="box-num">3. Page of Page</span>
                      <div class="box-val box-val-bold">${escapeHtml(box3Page)}</div>
                    </td>
                    <td style="width: 33%; border-top: none; border-left: none; border-bottom: none;">
                      <span class="box-num">4. Shipper's reference</span>
                      <div class="box-val">${escapeHtml(box4ShipperRef || '---')}</div>
                    </td>
                    <td style="width: 34%; border-top: none; border-right: none; border-bottom: none;">
                      <span class="box-num">5. Forwarder's ref</span>
                      <div class="box-val">${escapeHtml(box5ForwarderRef || '---')}</div>
                    </td>
                  </tr>
                </table>
              </td>
            </tr>
            ` : `
            <tr>
              <td style="padding: 0;">
                <table class="table-layout">
                  <tr>
                    <td style="width: 45%; border-top: none; border-left: none; border-bottom: none;">
                      <span class="box-num">3. Page of Page</span>
                      <div class="box-val box-val-bold">${escapeHtml(box3Page)}</div>
                    </td>
                    <td style="width: 55%; border-top: none; border-right: none; border-bottom: none;">
                      <span class="box-num">4. Shipper's reference</span>
                      <div class="box-val">${escapeHtml(box4ShipperRef || '---')}</div>
                    </td>
                  </tr>
                </table>
              </td>
            </tr>
            <tr>
              <td>
                <span class="box-num">5. Freight Forwarder's reference</span>
                <div class="box-val">${escapeHtml(box5ForwarderRef || '---')}</div>
              </td>
            </tr>
            `}
            <tr>
              <td style="background: #fafafa; padding: 4px;">
                <span class="box-num">SHIPPER'S DECLARATION</span>
                <div class="legal-text">
                  I hereby declare that the contents of this consignment are fully and accurately described below by the proper shipping name(s), and are classified, packaged, marked and labelled/placarded, and are in all respects in proper condition for transport according to the applicable international and national governmental regulations.
                </div>
              </td>
            </tr>
            <tr>
              <td style="height: 48px;">
                <span class="box-num">9. Additional handling information</span>
                <div class="box-val" style="color: #b91c1c; font-weight: 700; font-size: 7.5px;">
                  EMERGENCY CONTACT NUMBER: ${escapeHtml(box21Emergency || '---')}
                </div>
              </td>
            </tr>
          </table>
        </td>
      </tr>
    </table>

    <!-- Center Cargo Table (Unified Wide Box 14 + 3 Weight Columns) -->
    <table class="table-layout" style="border-top: none;">
      <tr style="background: #f8fafc;">
        <th style="width: 70%; text-align: left;">
          <span class="box-num">14. Shipping Marks | *Number and kind of packages; description of goods</span>
        </th>
        <th style="width: 10%;" class="right-col"><span class="box-num">Gross Mass (kg)</span></th>
        <th style="width: 10%;" class="right-col"><span class="box-num">Net Mass (kgs)</span></th>
        <th style="width: 10%;" class="right-col"><span class="box-num">Cube (m³)</span></th>
      </tr>
      <tr>
        <td style="padding: 4px 6px;">
          <div class="box-val" style="font-family: monospace; font-size: 7.5px; line-height: 1.25;">${escapeHtml(box14CargoBlock)}</div>
        </td>
        <td class="right-col"><div class="box-val box-val-bold">${escapeHtml(box16Gross || '---')}</div></td>
        <td class="right-col"><div class="box-val">${escapeHtml(box17Net || '---')}</div></td>
        <td class="right-col"><div class="box-val">${escapeHtml(box18Cube || '---')}</div></td>
      </tr>
      <tr>
        <td colspan="3" class="right-col" style="font-weight: bold; font-size: 8px; border-top: 1px solid #000; padding: 3px 6px;">
          Total cube (m3)
        </td>
        <td class="right-col" style="font-weight: bold; font-size: 8px; border-top: 1px solid #000; padding: 3px 6px;">
          <div class="box-val"></div>
        </td>
      </tr>
      <tr>
        <td colspan="4" style="background: #f8fafc; font-weight: bold; font-family: monospace; font-size: 7.5px; padding: 3px 6px; border-top: 1px solid #000;">
          Other Details : 
        </td>
      </tr>
    </table>

    <!-- Official IMO Equipment Row (Boxes 15, 16, 17, 18, 19) -->
    <table class="table-layout" style="border-top: none;">
      <tr style="background: #f8fafc;">
        <th style="width: 26%;"><span class="box-num">15. Container identification no.</span></th>
        <th style="width: 20%;"><span class="box-num">${isDiamond ? 'SEAL NO' : '16. Seal number(s)'}</span></th>
        <th style="width: 16%;"><span class="box-num">${isDiamond ? 'CNTR TYPE' : '17. Container size &amp; type'}</span></th>
        <th style="width: 18%;" class="right-col"><span class="box-num">18. Tare mass (kg)</span></th>
        <th style="width: 20%;" class="right-col"><span class="box-num">${isDiamond ? '19. Total gross (kg)' : '19. Total gross (incl. tare) (kg)'}</span></th>
      </tr>
      <tr>
        <td><div class="box-val box-val-bold">${escapeHtml(shipment.containerNumber || '---')}</div></td>
        <td><div class="box-val">${escapeHtml(shipment.sealNumber || '---')}</div></td>
        <td><div class="box-val">${escapeHtml(box17CntrType)}</div></td>
        <td class="right-col"><div class="box-val">${escapeHtml(box19Tare || '---')}</div></td>
        <td class="right-col"><div class="box-val box-val-bold" style="color: #047857;">${escapeHtml(box19Vgm || '---')}</div></td>
      </tr>
    </table>

    <!-- Bottom Signature Row (Boxes 20, 21, 22) -->
    <table class="table-layout" style="border-top: none;">
      <tr>
        <td style="width: 36%;">
          <span class="box-num">20. Container / Vehicle Packing Certificate ${isDiamond ? '(stamp & signature mandatory)' : ''}</span>
          <div class="legal-text">
            I hereby declare that the goods described above have been packed/loaded into the container/vehicle identified above in accordance with the applicable provisions.
          </div>
          <div style="margin-top: 6px; font-size: 7.5px;">
            <div>Name/Status: <strong>${escapeHtml(box20Declarant || 'AUTHORIZED SIGNATORY')}</strong></div>
            <div>Place and Date: ${escapeHtml(normalizeDgPlaceDate(val((id, lbl) => id.includes('place_date') || lbl.includes('place and date')) || shipment.dgDeclarationPlaceAndDate))}</div>
            <div style="margin-top: 2px;">Signature of Declarant:</div>
            <div style="height: 16px; border-bottom: 1px dotted #94a3b8; margin-top: 2px;"></div>
          </div>
        </td>
        <td style="width: 28%;">
          <span class="box-num">21. RECEIVING ORGANIZATION RECEIPT</span>
          <div class="legal-text">
            Received the above number of packages/containers in apparent good order and condition.
          </div>
          <div style="margin-top: 6px; font-size: 7.5px;">
            <div>Haulier: <span style="border-bottom: 1px dotted #94a3b8; display: inline-block; width: 60px;">&nbsp;</span></div>
            <div style="margin-top: 2px;">Vehicle Reg No: <span style="border-bottom: 1px dotted #94a3b8; display: inline-block; width: 50px;">&nbsp;</span></div>
            <div style="margin-top: 2px;">Driver Signature:</div>
            <div style="height: 16px; border-bottom: 1px dotted #94a3b8; margin-top: 2px;"></div>
          </div>
        </td>
        <td style="width: 36%;">
          <span class="box-num">22. Shipper's Declaration ${isDiamond ? '(stamp & signature mandatory)' : ''}</span>
          <div class="legal-text">
            I hereby declare that the contents of this consignment are fully and accurately described above by the proper shipping name, and are classified, packaged, marked and labeled/placarded and are in all respects in proper condition for transport according to the applicable international and national governmental regulations.
          </div>
          <div style="margin-top: 6px; font-size: 7.5px;">
            <div>Company Name: <strong>${escapeHtml(shipment.shipperName || '---')}</strong></div>
            <div>Declarant: ${escapeHtml(box22ShipperDecl || shipment.dgDeclarantName || 'AUTHORIZED SIGNATORY')}</div>
            <div>Place &amp; Date: ${escapeHtml(normalizeDgPlaceDate(val((id, lbl) => id.includes('place_date') || lbl.includes('place and date')) || shipment.dgDeclarationPlaceAndDate))}</div>
            <div style="margin-top: 2px;">Signature of Declarant:</div>
            <div style="height: 16px; border-bottom: 1px dotted #94a3b8; margin-top: 2px;"></div>
          </div>
        </td>
      </tr>
    </table>
  </div>

  ${includePallets ? renderPalletAnnexHtml(shipment) : ''}
</body>
</html>`;
}

// Standard BL commodity & package description is shared via containerPlanHelpers.buildStandardBlCargoDescription

/**
 * Renders authentic Ocean Bill of Lading Draft (Standard Carrier B/L Layout)
 */
function generateBlManifestHtml(
  shipment: ExtractedShipmentJSON,
  _format: FormatSchemaJSON,
  mappedFields: MappedManifestField[],
  refCode: string,
  includePallets: boolean
): string {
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

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <title>BILL OF LADING FOR OCEAN TRANSPORT - ${escapeHtml(refCode)}</title>
  <style>
    @page { size: A4 portrait; margin: 8mm 10mm; }
    * { box-sizing: border-box; -webkit-print-color-adjust: exact; print-color-adjust: exact; }
    body { font-family: "Cambria", Georgia, serif; margin: 0; padding: 12px; color: #000000; background: #ffffff; font-size: 10px; line-height: 1.25; }
    .bl-form-container { width: 100%; max-width: 820px; margin: 0 auto; background: #fff; }
    .table-layout { width: 100%; border-collapse: collapse; table-layout: fixed; }
    .table-layout td, .table-layout th { border: 1px solid #000; padding: 3px 5px; vertical-align: top; word-wrap: break-word; }
    .cell-title { font-family: "Tahoma", Arial, sans-serif; font-size: 8.5px; font-weight: 700; text-transform: uppercase; color: #000; display: inline-block; background-color: #C0C0C0; padding: 1px 4px; margin-bottom: 2px; }
    .cell-data { font-size: 10px; font-weight: normal; white-space: pre-wrap; color: #000; }
    .cell-data-bold { font-weight: 700; }
    .right-col { text-align: right; }
    .center-col { text-align: center; }
    .shaded-header { background-color: #C0C0C0 !important; font-family: "Tahoma", Arial, sans-serif; font-size: 9px; font-weight: 700; color: #000; }
    .annex-section { margin-top: 14px; border-top: 2px solid #000; padding-top: 8px; }
    .annex-title { font-size: 10.5px; font-weight: 800; text-transform: uppercase; margin: 0 0 6px 0; }
    .annex-table { width: 100%; border-collapse: collapse; font-size: 9px; }
    .annex-table th { background: #C0C0C0; border: 1px solid #000; padding: 4px; text-align: left; font-size: 8px; font-weight: bold; }
    .annex-table td { border: 1px solid #000; padding: 3px 5px; }
    @media print {
      body { padding: 0; }
      tr { page-break-inside: avoid; }
    }
  </style>
</head>
<body>
  <div class="bl-form-container">
    {/* Table 0: Main B/L Grid */}
    <table class="table-layout" style="border: 2px solid #000;">
      <!-- Row 0: Shipper: | BOOKING NO: -->
      <tr>
        <td style="width: 56%;">
          <span class="cell-title">Shipper:</span>
          <div class="cell-data" style="margin-top: 2px;">${escapeHtml(shipper)}</div>
        </td>
        <td style="width: 44%; background-color: #C0C0C0; vertical-align: middle;">
          <div style="font-family: 'Calibri', Arial, sans-serif; font-size: 11px; font-weight: bold; color: #000;">
            BOOKING NO:&nbsp;&nbsp;${escapeHtml(bookingNo || '---')}
          </div>
        </td>
      </tr>

      <!-- Row 1: Consignee: | Blank Cell -->
      <tr>
        <td>
          <span class="cell-title">Consignee:</span>
          <div class="cell-data" style="margin-top: 2px;">${escapeHtml(consignee)}</div>
        </td>
        <td style="background-color: #ffffff;">
          &nbsp;
        </td>
      </tr>

      <!-- Row 2: Notify Party: | Blank Cell -->
      <tr>
        <td>
          <span class="cell-title">Notify Party:</span>
          <div class="cell-data" style="margin-top: 2px;">${escapeHtml(notifyParty)}</div>
        </td>
        <td style="background-color: #ffffff;">
          &nbsp;
        </td>
      </tr>

      <!-- Row 3: Vessel and Voyage No: | Place of Receipt: -->
      <tr>
        <td>
          <span class="cell-title">Vessel and Voyage No:</span>
          <div class="cell-data cell-data-bold" style="margin-top: 2px;">${escapeHtml(vesselVoyage || '---')}</div>
        </td>
        <td>
          <span class="cell-title">Place of Receipt:</span>
          <span class="cell-data" style="margin-left: 4px;">${escapeHtml(placeOfReceipt)}</span>
        </td>
      </tr>

      <!-- Row 4: Port of Loading | Port of Discharge | Port of Delivery -->
      <tr>
        <td colspan="2" style="padding: 0; border: none;">
          <table class="table-layout" style="margin: -1px 0 0 0; width: 100%;">
            <tr>
              <td style="width: 33.33%;">
                <span class="cell-title">Port of Loading:</span>
                <div class="cell-data" style="margin-top: 2px;">${escapeHtml(pol)}</div>
              </td>
              <td style="width: 33.33%;">
                <span class="cell-title">Port of Discharge:</span>
                <div class="cell-data" style="margin-top: 2px;">${escapeHtml(pod || '---')}</div>
              </td>
              <td style="width: 33.34%;">
                <span class="cell-title">Port of Delivery:</span>
                <div class="cell-data" style="margin-top: 2px;">${escapeHtml(placeOfDelivery || '---')}</div>
              </td>
            </tr>
          </table>
        </td>
      </tr>
    </table>

    <!-- Main Cargo Table (3 columns: Row 5 & 6) -->
    <table class="table-layout" style="border: 2px solid #000; border-top: none;">
      <tr>
        <th class="shaded-header" style="width: 34%;">Container Nos. Marks &amp; Numbers</th>
        <th class="shaded-header" style="width: 50%;">Number and Kind of Packages<br/>Description of Goods</th>
        <th class="shaded-header right-col" style="width: 16%;">Gross Weight</th>
      </tr>
      <tr>
        <td style="min-height: 220px;">
          <div class="cell-data">${escapeHtml(marksAndNumbers || '---')}</div>
        </td>
        <td>
          <div class="cell-data" style="line-height: 1.35;">${escapeHtml(cargoDesc)}</div>
        </td>
        <td class="right-col">
          <div class="cell-data cell-data-bold">${escapeHtml(grossWt || '---')}</div>
          ${netWt ? `<div class="cell-data-bold" style="margin-top: 14px; text-align: right;">NET WEIGHT</div><div class="cell-data cell-data-bold">${escapeHtml(netWt)}</div>` : ''}
          ${shipment.volumeCbm > 0 ? `<div style="margin-top: 10px; font-size: 8.5px; font-weight: bold; text-align: right;">MEASUREMENT</div><div class="cell-data">${shipment.volumeCbm.toFixed(3)} CBM</div>` : ''}
        </td>
      </tr>
    </table>

    <!-- Row 7: Summary Bar (3 columns) -->
    <table class="table-layout" style="border: 2px solid #000; border-top: none;">
      <tr>
        <td style="width: 56%;">
          <span class="cell-title">Total No. of Containers /Packages:</span>
          <div class="cell-data cell-data-bold" style="margin-top: 2px;">
            ${String(contCount).padStart(2, '0')} / ${pCount} PLTS
          </div>
        </td>
        <td style="width: 28%;">
          <span class="cell-title">Movement:</span>
          <div class="cell-data cell-data-bold" style="margin-top: 2px;">${escapeHtml(movement)}</div>
        </td>
        <td style="width: 16%;">
          <span class="cell-title">Freight:</span>
          <div class="cell-data cell-data-bold" style="margin-top: 2px;">${escapeHtml(freightTerms)}</div>
        </td>
      </tr>
    </table>

    <!-- Table 1: Separate Equipment / Container Breakdown Table (5 Columns) -->
    <div style="height: 10px;"></div>
    <table class="table-layout" style="border: 1px solid #000; width: 100%;">
      <tr>
        <th style="width: 34%; font-family: 'Calibri', Arial, sans-serif; font-size: 8.5px; text-align: left; padding: 3px 5px;">CONT.NO.</th>
        <th style="width: 18%; font-family: 'Calibri', Arial, sans-serif; font-size: 8.5px; text-align: left; padding: 3px 5px;">Seal no.</th>
        <th style="width: 18%; font-family: 'Calibri', Arial, sans-serif; font-size: 8.5px; text-align: left; padding: 3px 5px;">Pallets</th>
        <th style="width: 15%; font-family: 'Calibri', Arial, sans-serif; font-size: 8.5px; text-align: right; padding: 3px 5px;">Gr.wt. kgs</th>
        <th style="width: 15%; font-family: 'Calibri', Arial, sans-serif; font-size: 8.5px; text-align: right; padding: 3px 5px;">Nt.wt.kgs</th>
      </tr>
      ${shipment.containers && shipment.containers.length > 1 ? shipment.containers.map((cont, cIdx) => {
        const cPallets = cont.palletIndices && cont.palletIndices.length > 0 && shipment.pallets
          ? cont.palletIndices.map(i => shipment.pallets[i]).filter(Boolean)
          : [];
        const cPalletCount = cPallets.length > 0 ? cPallets.length : Math.round(pCount / shipment.containers!.length);
        const cGross = cPallets.length > 0
          ? cPallets.reduce((s, p) => s + (p.grossWeightKg || 0), 0)
          : (shipment.grossWeightKg / shipment.containers!.length);
        const cNet = cPallets.length > 0
          ? cPallets.reduce((s, p) => s + (p.netWeightKg || 0), 0)
          : (shipment.netWeightKg / shipment.containers!.length);

        return `
      <tr>
        <td><div class="cell-data cell-data-bold">${escapeHtml(cont.containerNumber || `Container ${cIdx + 1}`)}</div></td>
        <td><div class="cell-data">${escapeHtml(cont.sealNumber || '---')}</div></td>
        <td><div class="cell-data">${cPalletCount} PALLETS</div></td>
        <td class="right-col"><div class="cell-data cell-data-bold">${cGross > 0 ? cGross.toFixed(2) : '0.00'}</div></td>
        <td class="right-col"><div class="cell-data">${cNet > 0 ? cNet.toFixed(2) : '0.00'}</div></td>
      </tr>`;
      }).join('') + `
      <tr style="font-weight: bold;">
        <td><div class="cell-data cell-data-bold">TOTAL (${shipment.containers.length} CONTAINERS)</div></td>
        <td><div class="cell-data">—</div></td>
        <td><div class="cell-data cell-data-bold">${pCount} PALLETS</div></td>
        <td class="right-col"><div class="cell-data cell-data-bold">${shipment.grossWeightKg.toFixed(2)}</div></td>
        <td class="right-col"><div class="cell-data cell-data-bold">${shipment.netWeightKg.toFixed(2)}</div></td>
      </tr>` : `
      <tr>
        <td><div class="cell-data cell-data-bold">${escapeHtml(shipment.containerNumber || '---')}</div></td>
        <td><div class="cell-data">${escapeHtml(shipment.sealNumber || '---')}</div></td>
        <td><div class="cell-data">${pCount} PALLETS</div></td>
        <td class="right-col"><div class="cell-data cell-data-bold">${shipment.grossWeightKg > 0 ? shipment.grossWeightKg.toFixed(2) : '0.00'}</div></td>
        <td class="right-col"><div class="cell-data">${shipment.netWeightKg > 0 ? shipment.netWeightKg.toFixed(2) : '0.00'}</div></td>
      </tr>`}
    </table>
  </div>

  ${includePallets ? renderPalletAnnexHtml(shipment) : ''}
</body>
</html>`;
}

/**
 * Renders Pallet Breakdown Annex
 */
function renderPalletAnnexHtml(shipment: ExtractedShipmentJSON): string {
  return `
  <div class="annex-section" style="max-width: 820px; margin: 14px auto 0 auto;">
    <h3 class="annex-title">Annex: Pallet-Level Packaging &amp; Weight Breakdown (${shipment.pallets.length} Pallets)</h3>
    <table class="annex-table">
      <thead>
        <tr>
          <th style="width: 35px;">#</th>
          <th>Pallet No.</th>
          <th>Model / Description</th>
          <th style="text-align: right;">Boxes</th>
          <th style="text-align: right;">Net Wt (kg)</th>
          <th style="text-align: right;">Gross Wt (kg)</th>
        </tr>
      </thead>
      <tbody>
        ${shipment.pallets.map((p, idx) => `
          <tr>
            <td>${idx + 1}</td>
            <td><strong>${escapeHtml(p.palletNumber)}</strong></td>
            <td>${escapeHtml(p.modelCode || '---')}</td>
            <td style="text-align: right;">${p.boxCount}</td>
            <td style="text-align: right;">${p.netWeightKg.toFixed(2)}</td>
            <td style="text-align: right;">${p.grossWeightKg.toFixed(2)}</td>
          </tr>
        `).join('')}
        <tr style="font-weight: 700; background: #e2e8f0;">
          <td colspan="3">TOTALS:</td>
          <td style="text-align: right;">${shipment.totalBoxes || shipment.pallets.reduce((s, p) => s + p.boxCount, 0)}</td>
          <td style="text-align: right;">${shipment.netWeightKg.toFixed(2)}</td>
          <td style="text-align: right;">${shipment.grossWeightKg.toFixed(2)}</td>
        </tr>
      </tbody>
    </table>
  </div>`;
}

/**
 * Downloads a standalone, print-ready HTML file
 */
export function downloadManifestHtml(
  shipment: ExtractedShipmentJSON,
  format: FormatSchemaJSON,
  mappedFields: MappedManifestField[],
  options: ManifestExportOptions = {}
): void {
  const html = generateManifestHtml(shipment, format, mappedFields, options);
  const blob = new Blob([html], { type: 'text/html;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  const docSlug = format.documentType === 'DG' ? 'DG_Manifest' : 'BL_Draft';
  const refCode = shipment.bookingNumber || shipment.invoiceNumbers?.[0] || 'Shipment';
  a.download = `${docSlug}_${refCode.replace(/[^a-zA-Z0-9_-]/g, '_')}.html`;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
}

/**
 * Opens a print dialog for direct PDF generation via the browser
 */
export function printManifestToPdf(
  shipment: ExtractedShipmentJSON,
  format: FormatSchemaJSON,
  mappedFields: MappedManifestField[],
  options: ManifestExportOptions = {}
): void {
  const html = generateManifestHtml(shipment, format, mappedFields, options);
  const printWindow = window.open('', '_blank');
  if (!printWindow) {
    console.warn('[printManifestToPdf] Popup blocked by browser.');
    if (typeof document !== 'undefined') {
      const notice = document.createElement('div');
      notice.setAttribute('role', 'alert');
      notice.textContent = 'Popup blocked. Please allow popups for this site to print PDF.';
      notice.style.cssText =
        'position:fixed;bottom:20px;right:20px;z-index:99999;background:#b91c1c;color:#fff;padding:10px 14px;border-radius:10px;font:600 12px/1.4 system-ui,sans-serif;box-shadow:0 8px 24px rgba(0,0,0,0.2);';
      document.body.appendChild(notice);
      setTimeout(() => notice.remove(), 4500);
    }
    return;
  }
  printWindow.document.open();
  printWindow.document.write(html);
  printWindow.document.close();
  printWindow.onload = () => {
    setTimeout(() => {
      printWindow.focus();
      printWindow.print();
    }, 250);
  };
}

