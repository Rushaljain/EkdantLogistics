import { describe, it, expect } from 'vitest';
import {
  computeInclusiveDaysInCfs,
  computeCfsRentRow,
  buildCfsRentReportForEntry,
  buildCfsRentReports,
  formatDateDashDDMMYYYY
} from '../cfsRentCalculator.ts';
import type { CFSLedgerEntry } from '../../types/index.ts';

describe('cfsRentCalculator', () => {
  it('formats dates consistently to DD-MM-YYYY', () => {
    expect(formatDateDashDDMMYYYY('04/12/2026')).toBe('04-12-2026');
    expect(formatDateDashDDMMYYYY('2026-12-04')).toBe('04-12-2026');
  });

  it('computes inclusive calendar days (Stuffing - Carting + 1) and returns 0 if stuffing < carting', () => {
    expect(computeInclusiveDaysInCfs('01/12/2026', '07/12/2026')).toBe(7);
    expect(computeInclusiveDaysInCfs('01/12/2026', '20/12/2026')).toBe(20);
    expect(computeInclusiveDaysInCfs('10/12/2026', '05/12/2026')).toBe(0);
  });

  it('clamps chargeable days at 0 within the 7-day free window and applies Rs.300/pallet carting', () => {
    const row = computeCfsRentRow(5, '01/12/2026', '04/12/2026', false, {
      invoiceNo: 'TAL000233',
      containerNo: 'FCIU4116339'
    });
    expect(row.daysInCfs).toBe(4);
    expect(row.chargeableDays).toBe(0);
    expect(row.cfsRent).toBe(0);
    expect(row.cartingCharges).toBe(1500);
    expect(row.totalCharges).toBe(1500);
    expect(row.invoiceNo).toBe('TAL000233');
    expect(row.containerNo).toBe('FCIU4116339');
  });

  it('charges Rs.30/day/pallet for up to 30 chargeable days and Rs.60/day/pallet for 31st+ chargeable day', () => {
    const row = computeCfsRentRow(2, '01/11/2026', '10/12/2026', false);
    expect(row.daysInCfs).toBe(40);
    expect(row.chargeableDays).toBe(33);
    expect(row.rentSlab1).toBe(1800);
    expect(row.rentSlab2).toBe(360);
    expect(row.cfsRent).toBe(2160);
    expect(row.cartingCharges).toBe(600);
    expect(row.totalCharges).toBe(2760);
  });

  it('groups landed pallets by cartingInDate and marks approx when stuffingDate is blank', () => {
    const entry = {
      id: 'e1',
      customInvoiceNo: 'CHW000431',
      customer: 'Tonina SA',
      pod: 'JEBEL ALI',
      stuffingDate: '',
      pallets: [
        { palletNumber: '7659', status: 'IN_WAREHOUSE', receiptStatus: 'RECEIVED', cartingInDate: '27/11/2026' },
        { palletNumber: '7660', status: 'IN_WAREHOUSE', receiptStatus: 'RECEIVED', cartingInDate: '27/11/2026' },
        { palletNumber: '7647', status: 'IN_WAREHOUSE', receiptStatus: 'PARTIALLY_RECEIVED', cartingInDate: '01/12/2026' },
        { palletNumber: '7699', status: 'PENDING_GATE_IN', receiptStatus: 'NOT_RECEIVED', cartingInDate: '' }
      ]
    } as unknown as CFSLedgerEntry;

    const report = buildCfsRentReportForEntry(entry, '10/12/2026');
    expect(report.isApprox).toBe(true);
    expect(report.stuffingDate).toBe('10-12-2026');
    expect(report.totalPallets).toBe(3);
    expect(report.rows).toHaveLength(2);
    expect(report.rows[0].cartingInDate).toBe('27-11-2026');
    expect(report.rows[0].palletCount).toBe(2);
    expect(report.rows[1].cartingInDate).toBe('01-12-2026');
    expect(report.rows[1].palletCount).toBe(1);
  });

  it('clubs customer invoices by dispatch and combines all dispatches in customer_monthly mode', () => {
    const entries = [
      {
        id: 'e1',
        customInvoiceNo: 'HLD000050',
        customer: 'ACME MOTORS',
        pod: 'JEDDAH',
        stuffingDate: '27/10/2026',
        pallets: [
          { palletNumber: '1', status: 'STUFFED_DISPATCHED', receiptStatus: 'RECEIVED', cartingInDate: '10/10/2026', stuffedDate: '27/10/2026', containerNo: 'DFSU1674243' },
          { palletNumber: '2', status: 'STUFFED_DISPATCHED', receiptStatus: 'RECEIVED', cartingInDate: '12/10/2026', stuffedDate: '27/10/2026', containerNo: 'DFSU1674243' }
        ]
      },
      {
        id: 'e2',
        customInvoiceNo: 'TAL000233',
        customer: 'ACME MOTORS',
        pod: 'JEDDAH',
        stuffingDate: '27/10/2026',
        pallets: [
          { palletNumber: '3', status: 'STUFFED_DISPATCHED', receiptStatus: 'RECEIVED', cartingInDate: '24/10/2026', stuffedDate: '27/10/2026', containerNo: 'FCIU4116339' }
        ]
      },
      {
        id: 'e3',
        customInvoiceNo: 'HS000281',
        customer: 'ACME MOTORS',
        pod: 'JEDDAH',
        stuffingDate: '30/10/2026',
        pallets: [
          { palletNumber: '4', status: 'STUFFED_DISPATCHED', receiptStatus: 'RECEIVED', cartingInDate: '24/10/2026', stuffedDate: '30/10/2026', containerNo: 'TCLU7306599' }
        ]
      }
    ] as unknown as CFSLedgerEntry[];

    // Dispatch mode: 27-10-2026 dispatch clubs HLD000050 (2 rows for different carting dates) + TAL000233 (1 row); 30-10-2026 is separate
    const byDispatch = buildCfsRentReports(entries, { mode: 'dispatch', todayStr: '31/10/2026' });
    expect(byDispatch).toHaveLength(2);
    expect(byDispatch[0].rows).toHaveLength(3); // HLD000050 split into 2 carting dates + TAL000233
    expect(byDispatch[0].containerLabel).toBe('2X20');
    expect(byDispatch[1].rows).toHaveLength(1);

    // Customer Monthly mode: all 3 invoices combined into 1 customer table
    const monthly = buildCfsRentReports(entries, { mode: 'customer_monthly', todayStr: '31/10/2026' });
    expect(monthly).toHaveLength(1);
    expect(monthly[0].rows).toHaveLength(4);
    expect(monthly[0].containerLabel).toBe('3X20');
  });
});
