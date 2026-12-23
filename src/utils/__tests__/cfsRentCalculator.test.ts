import { describe, it, expect } from 'vitest';
import {
  computeInclusiveDaysInCfs,
  computeCfsRentRow,
  buildCfsRentReportForEntry,
  formatDateDashDDMMYYYY
} from '../cfsRentCalculator.ts';
import type { CFSLedgerEntry } from '../../types/index.ts';

describe('cfsRentCalculator', () => {
  it('formats dates consistently to DD-MM-YYYY', () => {
    expect(formatDateDashDDMMYYYY('04/12/2026')).toBe('04-12-2026');
    expect(formatDateDashDDMMYYYY('2026-12-04')).toBe('04-12-2026');
  });

  it('computes inclusive calendar days (Sailing - Carting + 1) and returns 0 if sailing < carting', () => {
    expect(computeInclusiveDaysInCfs('01/12/2026', '07/12/2026')).toBe(7);
    expect(computeInclusiveDaysInCfs('01/12/2026', '20/12/2026')).toBe(20);
    expect(computeInclusiveDaysInCfs('10/12/2026', '05/12/2026')).toBe(0);
  });

  it('charges 0 rent within the 7-day free window and still applies Rs.300/pallet carting', () => {
    const row = computeCfsRentRow(5, '01/12/2026', '07/12/2026', false);
    expect(row.daysInCfs).toBe(7);
    expect(row.chargeableDays).toBe(0);
    expect(row.rentSlab1).toBe(0);
    expect(row.rentSlab2).toBe(0);
    expect(row.cfsRent).toBe(0);
    expect(row.cartingCharges).toBe(1500);
    expect(row.totalCharges).toBe(1500);
  });

  it('charges Rs.30/day/pallet for up to 30 chargeable days and Rs.60/day/pallet for 31st+ chargeable day', () => {
    // 40 inclusive days => 33 chargeable days => 30 days @ 30 + 3 days @ 60
    // Per pallet: 900 + 180 = 1080; for 2 pallets => 2160 rent + 600 carting = 2760
    const row = computeCfsRentRow(2, '01/11/2026', '10/12/2026', false);
    expect(row.daysInCfs).toBe(40);
    expect(row.chargeableDays).toBe(33);
    expect(row.rentSlab1).toBe(1800);
    expect(row.rentSlab2).toBe(360);
    expect(row.cfsRent).toBe(2160);
    expect(row.cartingCharges).toBe(600);
    expect(row.totalCharges).toBe(2760);
  });

  it('groups landed pallets strictly by cartingInDate and marks approx when sailingDate is blank', () => {
    const entry = {
      customInvoiceNo: 'CHW000431',
      customer: 'Tonina SA',
      pod: 'JEBEL ALI',
      sailingDate: '',
      pallets: [
        { palletNumber: '7659', status: 'IN_WAREHOUSE', receiptStatus: 'RECEIVED', cartingInDate: '27/11/2026' },
        { palletNumber: '7660', status: 'IN_WAREHOUSE', receiptStatus: 'RECEIVED', cartingInDate: '27/11/2026' },
        { palletNumber: '7647', status: 'IN_WAREHOUSE', receiptStatus: 'PARTIALLY_RECEIVED', cartingInDate: '01/12/2026' },
        { palletNumber: '7699', status: 'PENDING_GATE_IN', receiptStatus: 'NOT_RECEIVED', cartingInDate: '' }
      ]
    } as unknown as CFSLedgerEntry;

    const report = buildCfsRentReportForEntry(entry, '10/12/2026');
    expect(report.isApprox).toBe(true);
    expect(report.sailingDate).toBe('10-12-2026');
    expect(report.totalPallets).toBe(3); // excludes NOT_RECEIVED pallet 7699
    expect(report.rows).toHaveLength(2);
    expect(report.rows[0].cartingInDate).toBe('27-11-2026');
    expect(report.rows[0].palletCount).toBe(2);
    expect(report.rows[1].cartingInDate).toBe('01-12-2026');
    expect(report.rows[1].palletCount).toBe(1);
  });
});
