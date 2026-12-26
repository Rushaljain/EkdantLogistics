import React from 'react';
import { Plus, Trash2 } from 'lucide-react';
import { DateInput } from './DateInput.tsx';
import {
  parseShippingBillPairs,
  serializeShippingBillPairs,
  type ShippingBillPair
} from '../utils/containerPlanHelpers.ts';

interface ShippingBillPairsEditorProps {
  shippingBillNumbers: string;
  shippingBillDate: string;
  shippingBillEntries?: ShippingBillPair[];
  availableInvoices?: string[];
  onChange: (next: {
    shippingBillNumbers: string;
    shippingBillDate: string;
    shippingBillEntries: ShippingBillPair[];
  }) => void;
  testIdPrefix?: string;
}

/**
 * Shared paired Shipping Bill No. & Date editor: adding a new SB automatically adds
 * a matching Date field bound to that specific Shipping Bill row.
 */
export function ShippingBillPairsEditor({
  shippingBillNumbers,
  shippingBillDate,
  shippingBillEntries,
  availableInvoices = [],
  onChange,
  testIdPrefix = ''
}: ShippingBillPairsEditorProps): React.JSX.Element {
  const showInvoicePicker = availableInvoices.length > 1;
  const pairs = parseShippingBillPairs(shippingBillNumbers, shippingBillDate, shippingBillEntries);

  const handleAdd = () => {
    onChange(serializeShippingBillPairs([...pairs, { number: '', date: '' }]));
  };

  const handleUpdate = (idx: number, patch: Partial<ShippingBillPair>) => {
    const next = pairs.map((item, i) => (i === idx ? { ...item, ...patch } : item));
    onChange(serializeShippingBillPairs(next));
  };

  const handleRemove = (idx: number) => {
    const next = pairs.filter((_, i) => i !== idx);
    if (next.length === 0) {
      onChange({ shippingBillNumbers: '', shippingBillDate: '', shippingBillEntries: [] });
      return;
    }
    onChange(serializeShippingBillPairs(next));
  };

  return (
    <div className="sm:col-span-2 p-3 rounded-xl bg-surface-secondary/35 border border-divider/70 space-y-2.5">
      <div className="flex items-center justify-between">
        <div className="flex items-center space-x-2">
          <label className="block text-[11px] font-semibold text-content-secondary">
            Shipping Bill No(s) &amp; Date(s)
          </label>
          <span className="text-[10px] text-content-muted hidden sm:inline">
            Each SB number pairs directly with its SB date
          </span>
        </div>
        <button
          type="button"
          data-testid={`${testIdPrefix}add-shipping-bill-btn`}
          onClick={handleAdd}
          className="inline-flex items-center gap-1 text-[11px] font-semibold text-brand-primary hover:text-brand-primary/80 transition-colors px-2 py-0.5 rounded border border-brand-primary/30 hover:border-brand-primary/60 bg-brand-primary/5 cursor-pointer"
          title="Add another Shipping Bill No. & Date pair"
        >
          <Plus className="w-3 h-3" />
          <span>Add</span>
        </button>
      </div>

      <div className="space-y-2">
        {pairs.map((pair, idx) => (
          <div
            key={idx}
            data-testid={`${testIdPrefix}sb-pair-row-${idx}`}
            className="grid grid-cols-1 sm:grid-cols-12 gap-2 items-center"
          >
            <div className={showInvoicePicker ? 'sm:col-span-4' : 'sm:col-span-6'}>
              <input
                type="text"
                value={pair.number}
                onChange={(e) => handleUpdate(idx, { number: e.target.value })}
                placeholder={idx === 0 ? 'e.g. 5622160' : `SB #${idx + 1}`}
                className="w-full px-3 py-2 rounded-lg bg-input-bg border border-divider text-content-primary focus:outline-none focus:border-brand-primary text-xs"
              />
            </div>
            <div className={showInvoicePicker ? 'sm:col-span-4' : 'sm:col-span-5'}>
              <DateInput
                value={pair.date}
                onChange={(val) => handleUpdate(idx, { date: val })}
                placeholder={`SB #${idx + 1} Date (DD/MM/YYYY)`}
              />
            </div>
            {showInvoicePicker && (
              <div className="sm:col-span-3">
                <select
                  value={pair.invoiceNo || ''}
                  onChange={(e) => handleUpdate(idx, { invoiceNo: e.target.value })}
                  aria-label={`Invoice for SB #${idx + 1}`}
                  className="w-full px-2 py-2 rounded-lg bg-input-bg border border-divider text-content-primary focus:outline-none focus:border-brand-primary text-[11px] font-mono"
                >
                  <option value="">All / Auto</option>
                  {availableInvoices.map((inv) => (
                    <option key={inv} value={inv}>
                      #{inv}
                    </option>
                  ))}
                </select>
              </div>
            )}
            <div className="sm:col-span-1 flex justify-end">
              {pairs.length > 1 && (
                <button
                  type="button"
                  data-testid={`${testIdPrefix}remove-sb-pair-btn-${idx}`}
                  onClick={() => handleRemove(idx)}
                  className="p-1.5 rounded-lg text-content-secondary hover:text-rose-500 hover:bg-rose-50 transition-colors border border-transparent hover:border-rose-200 cursor-pointer"
                  title="Remove this shipping bill & date"
                >
                  <Trash2 className="w-4 h-4" />
                </button>
              )}
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}
