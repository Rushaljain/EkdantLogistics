/**
 * Centralized domain & company defaults for Aqua Total Logistics exports,
 * manifests, and fallback metadata. Update values here to propagate across
 * DG/BL WYSIWYG canvases, DOCX/Excel exporters, and normalizers.
 */
export const COMPANY_DEFAULTS = {
  shipperName: 'EXIDE INDUSTRIES LIMITED',
  shipperAddress: 'EXIDE HOUSE, 59/E, CHOWRINGHEE ROAD\nKOLKATA - 700 020, WEST BENGAL, INDIA',
  declarantName: 'MR. AMIT PAL EXPORT MANAGER',
  declarantNameSlash: 'MR. AMIT PAL / EXPORT MANAGER',
  emergencyContactName: 'MR. AMIT PAL',
  emergencyContactPhone: '9051157489',
  unNumber: '2794',
  properShippingName: 'BATTERIES, WET, FILLED WITH ACID',
  technicalName: 'LEAD ACID STORAGE BATTERIES',
  imoClass: '8',
  packingGroup: 'III',
  emsNumber: 'F-A, S-B',
  segregationGroup: 'SGG1',
  unPackingCode: '4G/Z 30/S/**IND/K/19700134',
  hsnCode: '85071000',
  freeTimeClause: '14 DAYS FREE TIME DETENTION AT DESTINATION',
  placeOfDeclarationCity: 'Mumbai, India'
} as const;
