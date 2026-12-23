import React, { useRef } from 'react';
import { Calendar } from 'lucide-react';
import { parseDateToIso } from '../utils/dateUtils.ts';

interface DateInputProps {
  value: string;
  onChange: (value: string) => void;
  placeholder?: string;
  className?: string;
  required?: boolean;
  disabled?: boolean;
  id?: string;
  minDate?: string;
}

export const DateInput: React.FC<DateInputProps> = ({
  value,
  onChange,
  placeholder = 'DD/MM/YYYY',
  className = '',
  required = false,
  disabled = false,
  id,
  minDate
}) => {
  const hiddenDateInputRef = useRef<HTMLInputElement>(null);
  const isoValue = parseDateToIso(value);
  const minIsoValue = minDate ? parseDateToIso(minDate) : '';

  const handleIsoChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const val = e.target.value;
    if (!val) {
      onChange('');
      return;
    }
    const [y, m, d] = val.split('-');
    if (y && m && d) {
      onChange(`${d}/${m}/${y}`);
    }
  };

  const handleIconClick = () => {
    if (hiddenDateInputRef.current) {
      try {
        if (typeof hiddenDateInputRef.current.showPicker === 'function') {
          hiddenDateInputRef.current.showPicker();
        } else {
          hiddenDateInputRef.current.focus();
        }
      } catch {
        hiddenDateInputRef.current.focus();
      }
    }
  };

  return (
    <div className="relative flex items-center w-full">
      <input
        type="text"
        id={id}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        placeholder={placeholder}
        required={required}
        disabled={disabled}
        className={`w-full px-3 py-2 pr-9 rounded-lg bg-surface border border-divider focus:border-brand-primary text-content-primary font-mono outline-none transition-colors ${className}`}
      />
      <div className="absolute right-2 top-1/2 -translate-y-1/2 flex items-center justify-center w-6 h-6">
        <button
          type="button"
          tabIndex={-1}
          onClick={handleIconClick}
          className="text-content-muted hover:text-brand-primary transition-colors cursor-pointer p-0.5"
          title="Choose date from calendar dropdown"
        >
          <Calendar className="w-4 h-4" />
        </button>
        <input
          ref={hiddenDateInputRef}
          type="date"
          tabIndex={-1}
          value={isoValue}
          min={minIsoValue || undefined}
          onChange={handleIsoChange}
          disabled={disabled}
          className="absolute inset-0 opacity-0 w-full h-full cursor-pointer pointer-events-auto"
          title="Choose date from calendar dropdown"
        />
      </div>
    </div>
  );
};
