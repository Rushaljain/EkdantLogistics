import React from 'react';

interface BrandLogoProps {
  tone?: 'light' | 'dark';
}

export function BrandLogo({ tone = 'light' }: BrandLogoProps): React.JSX.Element {
  const titleColor = tone === 'dark' ? 'text-content-on-dark' : 'text-content-primary';
  const subColor = tone === 'dark' ? 'text-content-on-dark-muted' : 'text-content-muted';

  return (
    <div className="flex items-center space-x-2 shrink-0">
      <img
        src="/favicon.png"
        alt="Aqua Total Logistics logo"
        className="w-7 h-7 object-contain shrink-0"
      />
      <div className="flex flex-col leading-tight">
        <span className={`text-xs font-bold tracking-tight ${titleColor}`}>AQUA TOTAL</span>
        <span className={`text-[8px] font-medium tracking-wider uppercase -mt-0.5 ${subColor}`}>
          LOGISTICS
        </span>
      </div>
    </div>
  );
}
