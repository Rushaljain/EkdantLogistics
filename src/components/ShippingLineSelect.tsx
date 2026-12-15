import React, { useState } from 'react';

const SHIPPING_LINE_OPTIONS = [
  'Mediterranean Shipping Company (MSC)',
  'Maersk',
  'CMA CGM',
  'COSCO Shipping Lines',
  'Hapag-Lloyd',
  'Ocean Network Express',
  'Evergreen Marine Corporation',
  'HMM Co. Ltd',
  'Yang Ming Marine Transport Corporation',
  'ZIM',
  'Wan Hai Lines',
  'Emirates Shipping Line: ESL',
  'Diamond Maritime',
  'KMTC',
  'V-Star',
  'NVOCC'
] as const;

const CUSTOM_SENTINEL = '__CUSTOM__';

interface ShippingLineSelectProps {
  value: string;
  onChange: (nextValue: string) => void;
  hasError?: boolean;
  testId?: string;
}

/**
 * Shared Carrier / Shipping Line dropdown covering primary shipping lines
 * with an optional Custom entry fallback for uncommon or legacy values.
 */
export function ShippingLineSelect({
  value,
  onChange,
  hasError = false,
  testId = 'carrier-shipping-line-select'
}: ShippingLineSelectProps): React.JSX.Element {
  const trimmed = (value || '').trim();
  const isPreset = SHIPPING_LINE_OPTIONS.some((opt) => opt === trimmed);
  const [forceCustom, setForceCustom] = useState<boolean>(Boolean(trimmed && !isPreset));
  const showCustomInput = forceCustom || Boolean(trimmed && !isPreset);

  const selectValue = showCustomInput ? CUSTOM_SENTINEL : trimmed;

  return (
    <div className="space-y-1.5">
      <select
        data-testid={testId}
        value={selectValue}
        onChange={(e) => {
          const picked = e.target.value;
          if (picked === CUSTOM_SENTINEL) {
            setForceCustom(true);
            if (isPreset) onChange('');
          } else {
            setForceCustom(false);
            onChange(picked);
          }
        }}
        className={`w-full bg-input-bg border rounded-lg px-3 py-2 text-content-primary focus:outline-none focus:border-brand-primary cursor-pointer ${
          hasError ? 'border-rose-400 bg-rose-50/40' : 'border-divider'
        }`}
      >
        <option value="">Select Shipping Line...</option>
        {SHIPPING_LINE_OPTIONS.map((line) => (
          <option key={line} value={line}>
            {line}
          </option>
        ))}
        <option value={CUSTOM_SENTINEL}>Other / Custom...</option>
      </select>

      {showCustomInput && (
        <input
          type="text"
          data-testid={`${testId}-custom`}
          value={value}
          onChange={(e) => onChange(e.target.value)}
          placeholder="Enter custom shipping line"
          className={`w-full bg-input-bg border rounded-lg px-3 py-1.5 text-xs text-content-primary focus:outline-none focus:border-brand-primary ${
            hasError ? 'border-rose-400 bg-rose-50/40' : 'border-divider'
          }`}
        />
      )}
    </div>
  );
}
