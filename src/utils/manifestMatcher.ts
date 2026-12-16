// Ekdant Logistics - Dynamic Manifest Matcher & Two-Way Session Enrichment
// Matches ExtractedShipmentJSON against FormatSchemaJSON and provides two-way sync between DG & BL manifests

import type { ExtractedShipmentJSON, FormatSchemaJSON, MappedManifestField } from '../types/index.ts';
import { cleanTechnicalName } from './dgTemplates.ts';
import { formatPairedShippingBillsForDoc } from './containerPlanHelpers.ts';
import {
  resolveFieldValueByKeywords,
  buildCombinedDgCargoBlock,
  normalizeShippingMarksWithPalletRanges,
  sanitizeDgCargoOverride,
  resolveShipmentBrandsLabel,
  normalizeShipmentState,
  formatIntegerToWordsUpper,
  IMDG_UN_LOOKUP
} from './manifestKeywordReference.ts';

/**
 * Deduplicates multiline text blocks preserving line order and removing duplicate lines (case-insensitive)
 */
export function deduplicateMultiLineText(text: string): string {
  if (!text) return '';
  const lines = text.split('\n');
  const uniqueLines: string[] = [];
  const seen = new Set<string>();

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed) {
      if (uniqueLines.length > 0 && uniqueLines[uniqueLines.length - 1] !== '') {
        uniqueLines.push('');
      }
      continue;
    }
    const lower = trimmed.toLowerCase();
    if (!seen.has(lower)) {
      seen.add(lower);
      uniqueLines.push(rawLine);
    }
  }

  while (uniqueLines.length > 0 && uniqueLines[uniqueLines.length - 1] === '') {
    uniqueLines.pop();
  }

  return uniqueLines.join('\n');
}

/**
 * Deduplicates comma/delimiter-separated string tokens case-insensitively
 */
export function deduplicateTokens(tokens: string[] | string, separator = ', '): string {
  if (!tokens) return '';
  const list = Array.isArray(tokens)
    ? tokens.map(s => String(s).trim()).filter(Boolean)
    : String(tokens).split(',').map(s => s.trim()).filter(Boolean);

  const unique: string[] = [];
  const seen = new Set<string>();

  for (const item of list) {
    const lower = item.toLowerCase();
    if (!seen.has(lower)) {
      seen.add(lower);
      unique.push(item);
    }
  }

  return unique.join(separator);
}

/**
 * Builds a dynamic mapped manifest list from a shipment JSON and a target format schema.
 * Populates known fields, evaluates composite math (e.g. VGM), and marks status.
 */
export function buildMappedManifest(
  rawShipment: ExtractedShipmentJSON,
  format: FormatSchemaJSON,
  customOverrides: Record<string, string> = {}
): MappedManifestField[] {
  // Always normalize shipment state at line 1 to eliminate any execution-order conflicts
  const shipment = normalizeShipmentState(rawShipment);
  return format.fields.map((field) => {
    let resolvedValue = '';

    // 1. Check if user provided a custom override for this specific template fieldId
    if (customOverrides[field.fieldId] !== undefined) {
      resolvedValue = customOverrides[field.fieldId];
    } else if (field.mappedShipmentKey && field.mappedShipmentKey in shipment) {
      // 2. Read value from ExtractedShipmentJSON
      const rawVal = shipment[field.mappedShipmentKey];

      if (Array.isArray(rawVal)) {
        resolvedValue = deduplicateTokens(rawVal.map(String));
      } else if (typeof rawVal === 'boolean') {
        resolvedValue = rawVal ? 'YES' : 'NO';
      } else if (typeof rawVal === 'number') {
        if (rawVal === 0) {
          resolvedValue = '';
        } else if (
          format.documentType === 'DG' &&
          (field.mappedShipmentKey === 'grossWeightKg' || field.mappedShipmentKey === 'netWeightKg' || field.mappedShipmentKey === 'tareWeightKg')
        ) {
          resolvedValue = `${rawVal.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })} KGS`;
        } else {
          resolvedValue = String(rawVal);
        }
      } else if (typeof rawVal === 'string') {
        resolvedValue = rawVal.trim();
        if (resolvedValue === '0' || resolvedValue === '---' || resolvedValue === 'NIL') {
          resolvedValue = resolvedValue === '0' ? '' : resolvedValue;
        } else if (
          format.documentType === 'DG' &&
          (field.mappedShipmentKey === 'grossWeightKg' || field.mappedShipmentKey === 'netWeightKg' || field.mappedShipmentKey === 'tareWeightKg')
        ) {
          if (!/\b(?:kgs?|kilograms?)\b/i.test(resolvedValue)) {
            const num = parseFloat(resolvedValue.replace(/,/g, ''));
            if (!isNaN(num) && num > 0) {
              resolvedValue = `${num.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })} KGS`;
            }
          }
        }
      }
    }

    const labelLower = field.labelInTemplate.toLowerCase();
    const fieldIdLower = field.fieldId.toLowerCase();

    // 3. Strict Box 19 / VGM Invariant:
    // NEVER copy grossWeightKg alone into Total gross (incl. tare) when tareWeightKg is 0 or blank.
    // Only when BOTH grossWeightKg > 0 AND tareWeightKg > 0 may it compute grossWeightKg + tareWeightKg.
    const isVgmField =
      fieldIdLower.includes('vgm') ||
      fieldIdLower.includes('total_gross_incl_tare') ||
      fieldIdLower.includes('total_weight_incl_tare') ||
      fieldIdLower === 'box_19_total_gross' ||
      fieldIdLower === 'box_19_total_gross_incl_tare' ||
      labelLower.includes('total gross (incl') ||
      labelLower.includes('total weight incl') ||
      labelLower.includes('incl. tare') ||
      labelLower.includes('including tare') ||
      labelLower.includes('verified gross mass');

    if (isVgmField) {
      if (shipment.grossWeightKg > 0 && shipment.tareWeightKg > 0) {
        resolvedValue = String(Number((shipment.grossWeightKg + shipment.tareWeightKg).toFixed(2)));
      } else {
        resolvedValue = '';
      }
    }

    // Free Time Clause: synchronize across bl_free_time, free_time_clause, and freeTimeClause
    const isFreeTimeField =
      field.mappedShipmentKey === 'freeTimeClause' ||
      fieldIdLower === 'bl_free_time' ||
      fieldIdLower === 'free_time' ||
      fieldIdLower === 'free_time_clause' ||
      labelLower.includes('free time');

    if (isFreeTimeField) {
      resolvedValue =
        customOverrides[field.fieldId] ||
        customOverrides['bl_free_time'] ||
        customOverrides['free_time_clause'] ||
        customOverrides['free_time'] ||
        shipment.freeTimeClause ||
        '14 DAYS DETENTION FREE AT DESTINATION';
    }

    // 4. Composite Party Blocks (Shipper, Consignee, Notify Party)
    const hasSeparateShipperAddress = format.fields.some(
      f => f.fieldId !== field.fieldId && f.mappedShipmentKey === 'shipperAddress'
    );
    const isShipperPartyBox =
      field.mappedShipmentKey === 'shipperAddress' ||
      (field.mappedShipmentKey === 'shipperName' && !hasSeparateShipperAddress) ||
      fieldIdLower.includes('box_1_shipper') ||
      fieldIdLower === 'bl_shipper' ||
      (labelLower.includes('shipper') && !labelLower.includes('reference') && !labelLower.includes('declaration'));

    if (isShipperPartyBox && !hasSeparateShipperAddress) {
      const parts: string[] = [];
      if (shipment.shipperName && shipment.shipperName.trim()) {
        parts.push(shipment.shipperName.trim());
      }
      if (shipment.shipperAddress && shipment.shipperAddress.trim()) {
        const addr = shipment.shipperAddress.trim();
        if (!shipment.shipperName || !addr.toLowerCase().startsWith(shipment.shipperName.trim().toLowerCase())) {
          parts.push(addr);
        } else {
          parts.length = 0;
          parts.push(addr);
        }
      }
      if (shipment.shipperIec && shipment.shipperIec.trim()) {
        parts.push(`IEC: ${shipment.shipperIec.trim()}`);
      }
      if (shipment.shipperGstin && shipment.shipperGstin.trim()) {
        parts.push(`GSTIN: ${shipment.shipperGstin.trim()}`);
      }
      if (shipment.onBehalfOf && shipment.onBehalfOf.trim()) {
        parts.push(`ON BEHALF OF:\n${shipment.onBehalfOf.trim()}`);
      }
      resolvedValue = parts.filter(Boolean).join('\n');
    }

    const hasSeparateConsigneeAddress = format.fields.some(
      f => f.fieldId !== field.fieldId && f.mappedShipmentKey === 'consigneeAddress'
    );
    const isConsigneePartyBox =
      field.mappedShipmentKey === 'consigneeAddress' ||
      (field.mappedShipmentKey === 'consigneeName' && !hasSeparateConsigneeAddress) ||
      fieldIdLower.includes('box_6_consignee') ||
      fieldIdLower === 'bl_consignee' ||
      labelLower.includes('consignee');

    if (isConsigneePartyBox && !hasSeparateConsigneeAddress) {
      if (shipment.consigneeName && shipment.consigneeAddress) {
        const addr = shipment.consigneeAddress.trim();
        const name = shipment.consigneeName.trim();
        if (!addr.toLowerCase().startsWith(name.toLowerCase())) {
          resolvedValue = `${name}\n${addr}`;
        } else {
          resolvedValue = addr;
        }
      } else if (shipment.consigneeName || shipment.consigneeAddress) {
        resolvedValue = (shipment.consigneeAddress || shipment.consigneeName).trim();
      }
    }

    const hasSeparateNotifyAddress = format.fields.some(
      f => f.fieldId !== field.fieldId && f.mappedShipmentKey === 'notifyPartyAddress'
    );
    const isNotifyPartyBox =
      field.mappedShipmentKey === 'notifyPartyAddress' ||
      (field.mappedShipmentKey === 'notifyPartyName' && !hasSeparateNotifyAddress) ||
      fieldIdLower.includes('notify_party') ||
      labelLower.includes('notify party');

    if (isNotifyPartyBox && !hasSeparateNotifyAddress) {
      if (shipment.notifyPartyName && shipment.notifyPartyAddress) {
        const addr = shipment.notifyPartyAddress.trim();
        const name = shipment.notifyPartyName.trim();
        if (!addr.toLowerCase().startsWith(name.toLowerCase())) {
          resolvedValue = `${name}\n${addr}`;
        } else {
          resolvedValue = addr;
        }
      } else if (shipment.notifyPartyName || shipment.notifyPartyAddress) {
        resolvedValue = (shipment.notifyPartyAddress || shipment.notifyPartyName).trim();
      }
    }

    // 5. Shipper's Reference / Invoice Reference (Box 4):
    // If invoiceNumbers is non-empty, include them alongside shipperReference so invoice numbers are never lost
    const isShipperRefBox =
      field.mappedShipmentKey === 'shipperReference' ||
      fieldIdLower.includes('shipper_ref') ||
      fieldIdLower === 'bl_export_references' ||
      labelLower.includes("shipper's ref") ||
      labelLower.includes('shipper reference') ||
      labelLower.includes('export references');

    if (isShipperRefBox) {
      const uniqueInvoices = Array.from(new Set((shipment.invoiceNumbers || []).map(s => s.trim()).filter(Boolean)));
      const invStr = uniqueInvoices.join(', ');
      const refStr = (shipment.shipperReference || '').trim();

      if (refStr && invStr) {
        const missingInvs = uniqueInvoices.filter(inv => !refStr.toLowerCase().includes(inv.toLowerCase()));
        if (missingInvs.length > 0) {
          resolvedValue = `${refStr}\nINV: ${missingInvs.join(', ')}`;
        } else {
          resolvedValue = refStr;
        }
      } else if (invStr) {
        resolvedValue = `INV: ${invStr}`;
      } else if (refStr) {
        resolvedValue = refStr;
      }
      resolvedValue = deduplicateMultiLineText(resolvedValue);
    }

    // 6. Composite Package Count & Type (e.g. "12 PALLETS (2880 BOXES)")
    const isCompositePkgCount =
      (fieldIdLower.includes('package') || labelLower.includes('package') || labelLower.includes('packages')) &&
      (labelLower.includes('number and kind') || labelLower.includes('kind of package') || labelLower.includes('no. & kind') || labelLower.includes('no of pkgs') || labelLower.includes('total packages') || labelLower.includes('total pkgs') || labelLower.includes('packages or units') || labelLower.includes('packages / units')) &&
      !labelLower.includes('description');

    if (isCompositePkgCount && customOverrides[field.fieldId] === undefined) {
      const outerCount = shipment.outerPackagingCount > 0 ? shipment.outerPackagingCount : shipment.totalPallets;
      const outerType = shipment.outerPackagingType ? shipment.outerPackagingType.trim() : 'PALLETS';
      const innerCount = shipment.innerPackageCount > 0 ? shipment.innerPackageCount : (shipment.totalBoxes > 0 ? shipment.totalBoxes : shipment.totalPackages);
      const innerType = shipment.innerPackageType ? shipment.innerPackageType.trim() : 'BOXES';

      if (outerCount > 0 && innerCount > 0) {
        resolvedValue = `${outerCount} ${outerType} (${innerCount} ${innerType})`;
      } else if (outerCount > 0) {
        resolvedValue = `${outerCount} ${outerType}`;
      } else if (innerCount > 0) {
        resolvedValue = `${innerCount} ${innerType}`;
      }
    }

    // 7. Box 14 / Combined DG Cargo Description Block
    const hasSeparateUnField = format.fields.some(
      f => f.fieldId !== field.fieldId && (f.mappedShipmentKey === 'unNumber' || f.fieldId.toLowerCase().includes('un_number'))
    );

    const isPureShippingMarksField =
      format.documentType !== 'DG' && (
        field.mappedShipmentKey === 'shippingMarks' ||
        fieldIdLower === 'box_14_shipping_marks' ||
        fieldIdLower === 'shipping_marks' ||
        (labelLower.includes('shipping marks') && !labelLower.includes('description of goods'))
      );

    const isCombinedDgCargoBox =
      format.documentType === 'DG' &&
      !isPureShippingMarksField &&
      (
        fieldIdLower === 'box_14_shipping_marks' ||
        fieldIdLower.includes('box_14_cargo') ||
        fieldIdLower.includes('combined_cargo') ||
        (labelLower.includes('number and kind of packages') && labelLower.includes('description of goods')) ||
        (labelLower.includes('shipping marks') && labelLower.includes('description of goods')) ||
        ((field.mappedShipmentKey === 'productDescription' || field.mappedShipmentKey === 'properShippingName') && !hasSeparateUnField)
      );

    if (isPureShippingMarksField && customOverrides[field.fieldId] === undefined) {
      resolvedValue = deduplicateMultiLineText(shipment.shippingMarks || '');
    } else if (isCombinedDgCargoBox) {
      const cleanCombined = deduplicateMultiLineText(buildCombinedDgCargoBlock(shipment, false));
      resolvedValue =
        customOverrides[field.fieldId] === undefined
          ? cleanCombined
          : sanitizeDgCargoOverride(resolvedValue, cleanCombined);
    }

    // 8. Strict Proper Shipping Name field (Box 15b): strictly official IMDG PSN, never the long commercial description
    const isPsnField =
      field.mappedShipmentKey === 'properShippingName' ||
      fieldIdLower.includes('proper_shipping_name') ||
      labelLower.includes('proper shipping name');

    if (isPsnField && customOverrides[field.fieldId] === undefined) {
      if (shipment.properShippingName && shipment.properShippingName.trim()) {
        resolvedValue = shipment.properShippingName.trim();
      } else if (shipment.unNumber) {
        const unDigits = shipment.unNumber.replace(/\D/g, '');
        const imdgRef = IMDG_UN_LOOKUP[unDigits];
        if (imdgRef) {
          resolvedValue = imdgRef.properShippingName;
        }
      }
    }

    // 9. Master BL Cargo Description & Packages Composite Assembly
    const isBlCargoDescriptionBox =
      format.documentType === 'BL' &&
      customOverrides[field.fieldId] === undefined &&
      (
        fieldIdLower.includes('cargo_description') ||
        fieldIdLower.includes('description_of_goods') ||
        fieldIdLower.includes('description_of_packages') ||
        labelLower.includes('description of goods') ||
        labelLower.includes('description of packages') ||
        labelLower.includes('kind of packages') ||
        labelLower.includes('particulars furnished by shipper') ||
        (labelLower.includes('packages') && labelLower.includes('description'))
      );

    if (isBlCargoDescriptionBox) {
      const descLines: string[] = [];
      const contType = shipment.containerType ? shipment.containerType.trim() : "20'";
      descLines.push(`1 X ${contType} FCL SAID TO CONTAIN`);

      const outerCount = shipment.outerPackagingCount > 0 ? shipment.outerPackagingCount : shipment.totalPallets;
      const outerType = shipment.outerPackagingType ? shipment.outerPackagingType.trim() : 'PALLETS';
      const innerCount = shipment.innerPackageCount > 0 ? shipment.innerPackageCount : (shipment.totalBoxes > 0 ? shipment.totalBoxes : shipment.totalPackages);
      const innerType = shipment.innerPackageType ? shipment.innerPackageType.trim() : 'BOXES';

      if (outerCount > 0) {
        descLines.push(`TOTAL ${outerCount} ${outerType} (${formatIntegerToWordsUpper(outerCount)})`);
      } else if (innerCount > 0) {
        descLines.push(`TOTAL ${innerCount} ${innerType}`);
      }

      if (shipment.productDescription && shipment.productDescription.trim()) {
        const cleanDesc = cleanTechnicalName(shipment.productDescription);
        if (cleanDesc) {
          descLines.push(cleanDesc);
        }
      }
      const existingText = descLines.join(' ');
      const hasBrandMention = /brand\s*name|brand\s*:/i.test(existingText);
      const resolvedBrandLabel = resolveShipmentBrandsLabel(shipment);
      if (resolvedBrandLabel && !hasBrandMention && !existingText.toLowerCase().includes(resolvedBrandLabel.toLowerCase())) {
        descLines.push(`BRAND: ${resolvedBrandLabel}`);
      }
      if (shipment.hsnCode && shipment.hsnCode.trim()) {
        const hsnClean = shipment.hsnCode.trim();
        const hasHsnMention = /h\.?s\.?\s*code/i.test(existingText);
        if (!hasHsnMention && !existingText.toLowerCase().includes(hsnClean.toLowerCase())) {
          descLines.push(`H.S. CODE NO. ${hsnClean}`);
        }
      }
      const sbPaired = formatPairedShippingBillsForDoc(
        shipment.shippingBillNumbers,
        shipment.shippingBillDate,
        shipment.shippingBillEntries
      );
      if (sbPaired) {
        const hasSbMention = /shipping\s*bill/i.test(existingText);
        if (!hasSbMention && !existingText.toLowerCase().includes(sbPaired.toLowerCase())) {
          descLines.push(`SHIPPING BILL NO(S): ${sbPaired}`);
        }
      }
      if (shipment.isDangerousGoods || shipment.unNumber) {
        const dgInfoParts: string[] = [];
        const unDigits = (shipment.unNumber || '').replace(/\D/g, '');
        if (unDigits && !existingText.includes(unDigits)) {
          dgInfoParts.push(`UN NO. ${unDigits}`);
        }
        if (shipment.imoClass && !existingText.includes(`CLASS: ${shipment.imoClass}`) && !existingText.includes(`CLASS ${shipment.imoClass}`)) {
          dgInfoParts.push(`IMCO CLASS: ${shipment.imoClass}`);
        }
        if (shipment.packingGroup && !existingText.includes(`PG: ${shipment.packingGroup}`) && !existingText.includes(`PG ${shipment.packingGroup}`)) {
          dgInfoParts.push(`PG: ${shipment.packingGroup}`);
        }
        if (dgInfoParts.length > 0) {
          descLines.push(dgInfoParts.join(' | '));
        }
      }
      if (shipment.freightTerms && shipment.freightTerms.trim()) {
        const ftStr = shipment.freightTerms.trim().toUpperCase();
        if (!existingText.toUpperCase().includes(ftStr)) {
          descLines.push(ftStr);
        }
      }
      if (shipment.freeTimeClause && shipment.freeTimeClause.trim()) {
        const ftc = shipment.freeTimeClause.trim();
        if (!existingText.toLowerCase().includes(ftc.toLowerCase())) {
          descLines.push(`"${ftc}"`);
        }
      }

      if (descLines.length > 0) {
        resolvedValue = deduplicateMultiLineText(descLines.join('\n'));
      }
    }

    // Append synthesized pallet number ranges from shipment.pallets[] into Marks and Numbers ONLY for BL formats (never in DG)
    const isMarksField =
      format.documentType !== 'DG' &&
      (field.mappedShipmentKey === 'shippingMarks' ||
        fieldIdLower.includes('shipping_marks') ||
        fieldIdLower.includes('marks_and_numbers') ||
        labelLower.includes('shipping marks') ||
        labelLower.includes('marks & nos') ||
        labelLower.includes('marks and numbers'));

    if (isMarksField) {
      resolvedValue = normalizeShippingMarksWithPalletRanges(
        resolvedValue,
        shipment.pallets,
        format.documentType === 'BL' ? shipment.consigneeName : undefined
      );
      resolvedValue = deduplicateMultiLineText(resolvedValue);
    }

    // BL Freight Box: keep blank as freight terms are already stated in Description of Goods
    const isBlFreightBox =
      format.documentType === 'BL' &&
      (fieldIdLower === 'bl_freight_terms' || fieldIdLower === 'freight' || fieldIdLower.includes('freight_term') || labelLower === 'freight:' || labelLower === 'freight');
    if (isBlFreightBox) {
      resolvedValue = '';
    }

    // 10. Container & Seal combined box
    if (
      (fieldIdLower.includes('container_seal') || (labelLower.includes('container') && labelLower.includes('seal'))) &&
      field.fieldType !== 'table'
    ) {
      const cleanCont = deduplicateTokens(shipment.containerNumber || '');
      const cleanSeal = deduplicateTokens(shipment.sealNumber || '');
      if (cleanCont && cleanSeal) {
        if (cleanCont.toLowerCase().includes('seal:')) {
          resolvedValue = cleanCont;
        } else {
          resolvedValue = `${cleanCont} / SEAL: ${cleanSeal}`;
        }
      } else if (cleanCont) {
        resolvedValue = cleanCont;
      }
    }

    // 10. Vessel and Voyage combined box
    if (
      (fieldIdLower.includes('vessel_voyage') || (labelLower.includes('vessel') && labelLower.includes('voyage'))) &&
      shipment.vesselName
    ) {
      const vName = shipment.vesselName.trim();
      const voyNum = (shipment.voyageNumber || '').trim();
      if (voyNum) {
        resolvedValue = vName.toLowerCase().includes(voyNum.toLowerCase())
          ? vName
          : `${vName} / ${voyNum}`;
      } else {
        resolvedValue = vName;
      }
    }

    // 10b. Name / Status of Declarant (Box 20 / Box 22)
    const isDeclarantField =
      format.documentType === 'DG' &&
      (
        field.mappedShipmentKey === 'dgDeclarantName' ||
        fieldIdLower.includes('declarant') ||
        labelLower.includes('declarant') ||
        fieldIdLower === 'box_20_container_packing_cert' ||
        fieldIdLower === 'box_22_shipper_declaration'
      );

    if (isDeclarantField && (!resolvedValue || /exide/i.test(resolvedValue) || resolvedValue === shipment.shipperName)) {
      resolvedValue = 'MR. AMIT PAL EXPORT MANAGER';
    }

    // 11. Global Keyword Reference & Cascading Fallback Engine
    let isValueBlank = !resolvedValue || resolvedValue.trim() === '' || resolvedValue.trim() === '0' || resolvedValue.trim() === '---';

    if (isValueBlank) {
      const keywordResolved = resolveFieldValueByKeywords(
        field.labelInTemplate,
        field.fieldId,
        shipment,
        format.documentType
      );
      if (keywordResolved) {
        resolvedValue = keywordResolved;
        isValueBlank = false;
      }
    }

    // 10. Secondary Smart Fallback Keyword Chains (when still blank)
    if (isValueBlank && !isVgmField) {
      // Chain 1: Transport Document / Booking / Reference Number Fields
      const isForwarderRefField =
        field.mappedShipmentKey === 'forwarderReference' ||
        fieldIdLower.includes('box_5') ||
        fieldIdLower.includes('forwarder') ||
        labelLower.includes('forwarder');

      const isTransportDocOrRefField =
        !isForwarderRefField &&
        !labelLower.includes('container') &&
        !labelLower.includes('seal') &&
        !labelLower.includes('declaration') &&
        (
          field.mappedShipmentKey === 'bookingNumber' ||
          field.mappedShipmentKey === 'shipperReference' ||
          fieldIdLower.includes('booking') ||
          fieldIdLower.includes('transport_doc') ||
          fieldIdLower.includes('doc_no') ||
          fieldIdLower.includes('document_no') ||
          fieldIdLower.includes('bill_of_lading') ||
          labelLower.includes('transport document') ||
          labelLower.includes('booking') ||
          labelLower.includes('bill of lading') ||
          labelLower.includes('b/l no') ||
          labelLower.includes('bol no') ||
          labelLower.includes('document no') ||
          labelLower.includes('invoice ref') ||
          labelLower.includes('export ref') ||
          labelLower.includes('reference')
        );

      if (isForwarderRefField) {
        resolvedValue = shipment.forwarderReference || '';
      } else if (isTransportDocOrRefField) {
        // Fallback 1: Commercial invoice numbers joined
        if (shipment.invoiceNumbers && shipment.invoiceNumbers.length > 0) {
          resolvedValue = deduplicateTokens(shipment.invoiceNumbers);
        }
        // Fallback 2: Shipper reference
        else if (shipment.shipperReference && shipment.shipperReference.trim()) {
          resolvedValue = shipment.shipperReference.trim();
        }
      }

      // Chain 2: Shipping Marks / Package Description Fields
      const isMarksOrPackageField =
        field.mappedShipmentKey === 'shippingMarks' ||
        field.mappedShipmentKey === 'productDescription' ||
        fieldIdLower.includes('shipping_marks') ||
        fieldIdLower.includes('cargo_description') ||
        fieldIdLower.includes('package') ||
        labelLower.includes('shipping marks') ||
        labelLower.includes('marks & nos') ||
        labelLower.includes('marks and numbers') ||
        labelLower.includes('packages') ||
        labelLower.includes('package description') ||
        labelLower.includes('description of goods');

      if ((!resolvedValue || resolvedValue.trim() === '') && isMarksOrPackageField) {
        // If it's a numeric package count field
        if (field.fieldType === 'number' || labelLower.includes('package count') || labelLower.includes('total number of packages')) {
          if (shipment.totalPallets > 0) {
            resolvedValue = String(shipment.totalPallets);
          } else if (shipment.outerPackagingCount > 0) {
            resolvedValue = String(shipment.outerPackagingCount);
          } else if (shipment.totalBoxes > 0) {
            resolvedValue = String(shipment.totalBoxes);
          } else if (shipment.innerPackageCount > 0) {
            resolvedValue = String(shipment.innerPackageCount);
          }
        } else {
          // Fallback 1: shipment.shippingMarks (never inject into DG formats — only Cargo Description belongs there)
          if (format.documentType !== 'DG' && shipment.shippingMarks && shipment.shippingMarks.trim()) {
            resolvedValue = shipment.shippingMarks.trim();
          }
          // Fallback 2: combine shipment.productDescription + packaging counts
          else {
            const pkgParts: string[] = [];
            if (shipment.outerPackagingCount > 0) {
              pkgParts.push(`${shipment.outerPackagingCount} ${shipment.outerPackagingType || 'PALLETS'}`);
            }
            if (shipment.innerPackageCount > 0) {
              pkgParts.push(`${shipment.innerPackageCount} ${shipment.innerPackageType || 'BOXES'}`);
            }
            const pkgStr = pkgParts.join(' / ');
            const descStr = shipment.productDescription || shipment.properShippingName || '';
            if (pkgStr && descStr) {
              resolvedValue = `${pkgStr}\n${descStr}`;
            } else if (pkgStr || descStr) {
              resolvedValue = pkgStr || descStr;
            }
          }
        }
      }

      // Chain 3: Port & Routing Fields (portOfLoading, portOfDischarge, finalDestination)
      const isPodField =
        field.mappedShipmentKey === 'portOfDischarge' ||
        field.mappedShipmentKey === 'portOfDischargeDg' ||
        fieldIdLower.includes('port_of_discharge') ||
        fieldIdLower.includes('discharge') ||
        labelLower.includes('port of discharge') ||
        labelLower.includes('discharge port');

      const isDestField =
        field.mappedShipmentKey === 'finalDestination' ||
        field.mappedShipmentKey === 'placeOfDelivery' ||
        fieldIdLower.includes('destination') ||
        fieldIdLower.includes('place_of_delivery') ||
        labelLower.includes('final destination') ||
        labelLower.includes('destination') ||
        labelLower.includes('place of delivery');

      const isPolField =
        field.mappedShipmentKey === 'portOfLoading' ||
        field.mappedShipmentKey === 'placeOfReceipt' ||
        fieldIdLower.includes('port_of_loading') ||
        fieldIdLower.includes('place_of_receipt') ||
        labelLower.includes('port of loading') ||
        labelLower.includes('place of receipt');

      if ((!resolvedValue || resolvedValue.trim() === '') && isPodField) {
        // Fallback: If portOfDischarge is empty in a BL format, fallback to finalDestination / placeOfDelivery / portOfDischargeDg
        resolvedValue = shipment.portOfDischarge || shipment.finalDestination || shipment.placeOfDelivery || shipment.portOfDischargeDg || '';
      } else if ((!resolvedValue || resolvedValue.trim() === '') && isDestField) {
        // Fallback: If finalDestination is empty, fallback to portOfDischarge / placeOfDelivery
        resolvedValue = shipment.finalDestination || shipment.portOfDischarge || shipment.placeOfDelivery || '';
      } else if ((!resolvedValue || resolvedValue.trim() === '') && isPolField) {
        // Fallback: If portOfLoading is empty, fallback to placeOfReceipt (and vice versa)
        resolvedValue = shipment.portOfLoading || shipment.placeOfReceipt || '';
      }
    }

    // Determine status: strictly "" or "0" is PENDING_BLANK. If populated via fallback or primary, mark POPULATED
    const isPopulated = resolvedValue.trim() !== '' && resolvedValue.trim() !== '0' && resolvedValue.trim() !== '---';

    // Assign fieldCategory: Stage-2 Carrier / Operational fields vs Signatures vs Core Invoice Data
    let fieldCategory: 'INVOICE_DATA' | 'STAGE2_CARRIER' | 'SIGNATURE_HAULIER' = 'INVOICE_DATA';

    const isSignature =
      fieldIdLower.includes('signature') ||
      fieldIdLower.includes('haulier') ||
      fieldIdLower.includes('driver') ||
      fieldIdLower.includes('vehicle_reg') ||
      fieldIdLower.includes('receiving_org') ||
      labelLower.includes('signature') ||
      labelLower.includes('haulier') ||
      labelLower.includes('vehicle reg') ||
      labelLower.includes('driver') ||
      labelLower.includes('receiving organization') ||
      labelLower.includes('certificate of packing') ||
      labelLower.includes('container packing certificate') ||
      labelLower.includes('shipper declaration');

    const isStage2 =
      fieldIdLower.includes('container') ||
      fieldIdLower.includes('seal') ||
      fieldIdLower.includes('tare') ||
      fieldIdLower.includes('vgm') ||
      fieldIdLower.includes('vessel') ||
      fieldIdLower.includes('voyage') ||
      fieldIdLower.includes('carrier') ||
      fieldIdLower.includes('pre_carriage') ||
      fieldIdLower.includes('shipping_bill') ||
      fieldIdLower.includes('free_time') ||
      fieldIdLower.includes('cube') ||
      fieldIdLower.includes('volume') ||
      labelLower.includes('container') ||
      labelLower.includes('seal') ||
      labelLower.includes('tare') ||
      labelLower.includes('incl. tare') ||
      labelLower.includes('vgm') ||
      labelLower.includes('vessel') ||
      labelLower.includes('voyage') ||
      labelLower.includes('carrier') ||
      labelLower.includes('pre-carriage') ||
      labelLower.includes('shipping bill') ||
      labelLower.includes('free time') ||
      labelLower.includes('cube') ||
      labelLower.includes('measurement');

    if (isSignature) {
      fieldCategory = 'SIGNATURE_HAULIER';
    } else if (isStage2) {
      fieldCategory = 'STAGE2_CARRIER';
    }

    return {
      fieldId: field.fieldId,
      labelInTemplate: field.labelInTemplate,
      sectionName: field.sectionName || 'General Details',
      fieldType: field.fieldType,
      mappedShipmentKey: field.mappedShipmentKey,
      value: isPopulated ? resolvedValue : '',
      status: isPopulated ? 'POPULATED' : 'PENDING_BLANK',
      fieldCategory
    };
  });
}

/**
 * Updates central ExtractedShipmentJSON when an operator edits a mapped field in either DG or BL manifest.
 * Handles two-way decomposition of composite fields back to atomic shipment state.
 */
export function updateShipmentFromManifestField(
  currentShipment: ExtractedShipmentJSON,
  field: MappedManifestField,
  newValue: string
): ExtractedShipmentJSON {
  const updated: ExtractedShipmentJSON = { ...currentShipment };
  const key = field.mappedShipmentKey;
  const fieldIdLower = field.fieldId.toLowerCase();
  const labelLower = field.labelInTemplate.toLowerCase();

  if (key && key in updated) {
    const currentVal = updated[key];

    if (typeof currentVal === 'number') {
      const parsedNum = parseFloat(newValue.replace(/,/g, ''));
      (updated as any)[key] = isNaN(parsedNum) ? 0 : parsedNum;
    } else if (typeof currentVal === 'boolean') {
      (updated as any)[key] = newValue.trim().toLowerCase() === 'true' || newValue.trim().toLowerCase() === 'yes';
    } else if (Array.isArray(currentVal)) {
      (updated as any)[key] = newValue
        .split(',')
        .map(s => s.trim())
        .filter(Boolean);
    } else {
      (updated as any)[key] = newValue;
    }
  }

  // Two-way composite decomposition:

  // 1. Shipper Party Block (Shipper Name, Address, and ON BEHALF OF)
  if (
    key === 'shipperAddress' ||
    key === 'shipperName' ||
    fieldIdLower.includes('shipper') ||
    (labelLower.includes('shipper') && !labelLower.includes('ref'))
  ) {
    let shipperContent = newValue;
    if (newValue.includes('ON BEHALF OF:')) {
      const [shipperPart, onBehalfPart] = newValue.split(/ON BEHALF OF:\s*/i);
      updated.onBehalfOf = onBehalfPart.trim();
      shipperContent = shipperPart;
    }

    const rawLines = shipperContent.trim().split('\n').map(l => l.trim()).filter(Boolean);
    const cleanAddressLines: string[] = [];

    for (const line of rawLines) {
      if (/^IEC:\s*/i.test(line)) {
        updated.shipperIec = line.replace(/^IEC:\s*/i, '').trim();
      } else if (/^GSTIN:\s*/i.test(line)) {
        updated.shipperGstin = line.replace(/^GSTIN:\s*/i, '').trim();
      } else {
        cleanAddressLines.push(line);
      }
    }

    if (cleanAddressLines.length > 0) {
      updated.shipperName = cleanAddressLines[0];
      updated.shipperAddress = cleanAddressLines.slice(1).join('\n') || cleanAddressLines[0];
    }
  }

  // 2. Consignee Party Block
  if (
    key === 'consigneeAddress' ||
    key === 'consigneeName' ||
    fieldIdLower.includes('consignee') ||
    labelLower.includes('consignee')
  ) {
    const lines = newValue.trim().split('\n').map(l => l.trim()).filter(Boolean);
    if (lines.length > 1) {
      updated.consigneeName = lines[0];
      updated.consigneeAddress = lines.slice(1).join('\n');
    }
  }

  // 3. Notify Party Block
  if (
    key === 'notifyPartyAddress' ||
    key === 'notifyPartyName' ||
    fieldIdLower.includes('notify') ||
    labelLower.includes('notify')
  ) {
    const lines = newValue.trim().split('\n').map(l => l.trim()).filter(Boolean);
    if (lines.length > 1) {
      updated.notifyPartyName = lines[0];
      updated.notifyPartyAddress = lines.slice(1).join('\n');
    }
  }

  // 4. Shipper's Reference & Invoice Reference
  if (
    key === 'shipperReference' ||
    fieldIdLower.includes('shipper_ref') ||
    labelLower.includes("shipper's ref") ||
    labelLower.includes('export ref')
  ) {
    if (newValue.includes('INV:')) {
      const [refPart, invPart] = newValue.split(/INV:\s*/i);
      updated.shipperReference = refPart.trim();
      updated.invoiceNumbers = invPart.split(',').map(s => s.trim()).filter(Boolean);
    }
  }

  // 5. Container & Seal decomposition
  if (fieldIdLower.includes('container_seal') || labelLower.includes('seal')) {
    if (newValue.includes('/')) {
      const parts = newValue.split('/').map(s => s.trim());
      updated.containerNumber = parts[0] || updated.containerNumber;
      updated.sealNumber = (parts[1] || '').replace(/^SEAL:\s*/i, '') || updated.sealNumber;
    }
  }

  // 6. Vessel & Voyage decomposition
  if (fieldIdLower.includes('vessel_voyage') || labelLower.includes('voyage')) {
    if (newValue.includes('/')) {
      const parts = newValue.split('/').map(s => s.trim());
      updated.vesselName = parts[0] || updated.vesselName;
      updated.voyageNumber = parts[1] || updated.voyageNumber;
    }
  }

  // 7. Direct VGM / Total Gross Mass including Tare adjustment
  const isVgm =
    fieldIdLower.includes('vgm') ||
    fieldIdLower.includes('total_gross_incl_tare') ||
    labelLower.includes('total gross (incl') ||
    labelLower.includes('incl. tare') ||
    labelLower.includes('including tare');

  if (isVgm) {
    const enteredVgm = parseFloat(newValue.replace(/,/g, ''));
    if (!isNaN(enteredVgm) && updated.grossWeightKg > 0 && enteredVgm > updated.grossWeightKg) {
      updated.tareWeightKg = Number((enteredVgm - updated.grossWeightKg).toFixed(2));
    }
  }

  // 8. Free Time Clause synchronization
  if (
    key === 'freeTimeClause' ||
    fieldIdLower === 'bl_free_time' ||
    fieldIdLower === 'free_time' ||
    fieldIdLower === 'free_time_clause' ||
    labelLower.includes('free time')
  ) {
    updated.freeTimeClause = newValue;
  }

  return updated;
}

/**
 * Aggregates summary statistics for a mapped manifest
 */
export function getManifestStats(fields: MappedManifestField[]) {
  const total = fields.length;
  const populated = fields.filter(f => f.status === 'POPULATED').length;
  const pending = total - populated;
  const percentage = total > 0 ? Math.round((populated / total) * 100) : 0;

  // Breakdown by fieldCategory
  const invoiceDataFields = fields.filter(f => f.fieldCategory === 'INVOICE_DATA' || !f.fieldCategory);
  const invoiceDataTotal = invoiceDataFields.length;
  const invoiceDataPopulated = invoiceDataFields.filter(f => f.status === 'POPULATED').length;
  const invoiceDataPending = invoiceDataTotal - invoiceDataPopulated;
  const invoiceDataPercentage = invoiceDataTotal > 0 ? Math.round((invoiceDataPopulated / invoiceDataTotal) * 100) : 0;

  const stage2Pending = fields.filter(f => f.fieldCategory === 'STAGE2_CARRIER' && f.status === 'PENDING_BLANK').length;
  const signaturePending = fields.filter(f => f.fieldCategory === 'SIGNATURE_HAULIER' && f.status === 'PENDING_BLANK').length;

  return {
    total,
    populated,
    pending,
    percentage,
    invoiceDataTotal,
    invoiceDataPopulated,
    invoiceDataPending,
    invoiceDataPercentage,
    stage2Pending,
    signaturePending
  };
}

/**
 * Groups manifest fields by section for clean accordion/card rendering
 */
export function groupManifestFieldsBySection(
  fields: MappedManifestField[]
): Record<string, MappedManifestField[]> {
  const groups: Record<string, MappedManifestField[]> = {};
  for (const field of fields) {
    const sec = field.sectionName || 'General Details';
    if (!groups[sec]) {
      groups[sec] = [];
    }
    groups[sec].push(field);
  }
  return groups;
}

const CONTAINER_SPECIFIC_OVERRIDE_KEYS = new Set([
  'box_14_shipping_marks',
  'box_15_package_details',
  'box_16_seal_number',
  'box_16_gross_mass_kg',
  'box_17_net_mass_kg',
  'box_18_cube_m3',
  'box_19_container_and_seal_number',
  'box_19_tare_mass_kg',
  'box_19_total_gross_weight',
  'cargo_description',
  'shipping_marks',
  'bl_container_marks'
]);

/**
 * Strips container-specific manual overrides when scoping or exporting individual containers
 * in multi-container shipments so Container 1 specs never leak onto Container 2+.
 */
export function buildSafeContainerOverrides(
  customOverrides: Record<string, string> = {},
  isMultiContainer: boolean
): Record<string, string> {
  if (!isMultiContainer) return customOverrides;
  const filtered: Record<string, string> = {};
  Object.entries(customOverrides).forEach(([k, v]) => {
    if (!CONTAINER_SPECIFIC_OVERRIDE_KEYS.has(k)) {
      filtered[k] = v;
    }
  });
  return filtered;
}

/**
 * Slices a shipment JSON down to a single container's pallets, weights, shipping marks,
 * container number, seal number, and tare weight for accurate per-container DG preview & export.
 */
export function buildContainerScopedShipment(
  shipment: ExtractedShipmentJSON,
  containerId?: string
): ExtractedShipmentJSON {
  const containers = shipment.containers || [];
  if (containers.length === 0) return shipment;

  const cont = (containerId ? containers.find((c) => c.id === containerId) : containers[0]) || containers[0];
  if (!cont) return shipment;

  if (containers.length === 1) {
    return {
      ...shipment,
      containerNumber: cont.containerNumber || shipment.containerNumber,
      sealNumber: cont.sealNumber || shipment.sealNumber,
      tareWeightKg: cont.tareWeightKg || shipment.tareWeightKg
    };
  }

  let scopedPallets = (cont.palletIndices && cont.palletIndices.length > 0)
    ? cont.palletIndices.map((idx) => shipment.pallets[idx]).filter(Boolean)
    : [];

  if (scopedPallets.length === 0 && cont.assignedPalletIds && cont.assignedPalletIds.length > 0) {
    const idSet = new Set(cont.assignedPalletIds);
    scopedPallets = shipment.pallets.filter((p) => idSet.has(p.id || '') || idSet.has(p.palletNumber));
  }

  if (scopedPallets.length === 0 && cont.pallets && cont.pallets.length > 0) {
    const numSet = new Set((cont.pallets as Array<{ palletNumber?: string; id?: string }>).map((p) => p.palletNumber || p.id).filter(Boolean));
    scopedPallets = shipment.pallets.filter((p) => numSet.has(p.palletNumber) || numSet.has(p.id || ''));
  }

  const scopedBoxes = scopedPallets.reduce((s, p) => s + (p.boxCount || 0), 0);
  const scopedGross = scopedPallets.reduce((s, p) => s + (p.grossWeightKg || 0), 0);
  const scopedNet = scopedPallets.reduce((s, p) => s + (p.netWeightKg || 0), 0);
  const scopedMarks = normalizeShippingMarksWithPalletRanges(
    shipment.shippingMarks || '',
    scopedPallets
  );

  return {
    ...shipment,
    containerNumber: cont.containerNumber || '',
    sealNumber: cont.sealNumber || '',
    containerType: '20GP' as const,
    tareWeightKg: cont.tareWeightKg || 0,
    totalPallets: scopedPallets.length,
    outerPackagingCount: scopedPallets.length,
    totalBoxes: scopedBoxes,
    totalPackages: scopedBoxes,
    innerPackageCount: scopedBoxes,
    grossWeightKg: scopedGross,
    netWeightKg: scopedNet,
    shippingMarks: scopedMarks,
    pallets: scopedPallets
  };
}

/**
 * Validates that every container in the shipment and shipment-level transport fields
 * are completed before download or stock-out dispatch.
 */
export function validateShipmentSpecsForDispatch(
  shipment: ExtractedShipmentJSON
): { ok: boolean; missingSummary: string } {
  const isBlankRef = (v?: string, disallowContainerPrefix = false) => {
    const s = (v || '').trim();
    if (!s || s === '---') return true;
    if (disallowContainerPrefix && /^Container\s+\d+$/i.test(s)) return true;
    return false;
  };

  const issues: string[] = [];
  const containers = shipment.containers || [];
  if (containers.length > 0) {
    containers.forEach((c, idx) => {
      const cLabel = c.label || `Container ${idx + 1}`;
      const cMissing: string[] = [];
      if (isBlankRef(c.containerNumber, true)) cMissing.push('Container No.');
      if (isBlankRef(c.sealNumber)) cMissing.push('Seal No.');
      if (cMissing.length > 0) issues.push(`${cLabel}: ${cMissing.join(', ')}`);
    });
  } else {
    if (isBlankRef(shipment.containerNumber, true)) issues.push('Container No.');
    if (isBlankRef(shipment.sealNumber)) issues.push('Seal No.');
  }

  if (isBlankRef(shipment.bookingNumber)) issues.push('Booking No.');
  if (isBlankRef(shipment.carrierName)) issues.push('Carrier');
  if (isBlankRef(shipment.vesselName)) issues.push('Vessel');

  return {
    ok: issues.length === 0,
    missingSummary: issues.join(' | ')
  };
}
