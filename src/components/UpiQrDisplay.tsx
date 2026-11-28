import React, { useState } from 'react';
import { Check, Copy, QrCode } from 'lucide-react';

interface UpiQrDisplayProps {
  upiId: string;
  payeeName: string;
  amountInr: number;
  qrImageUrl?: string;
}

export function UpiQrDisplay({ upiId, payeeName, amountInr, qrImageUrl }: UpiQrDisplayProps) {
  const [copied, setCopied] = useState(false);

  const handleCopy = () => {
    void navigator.clipboard?.writeText(upiId);
    setCopied(true);
    setTimeout(() => setCopied(false), 1800);
  };

  return (
    <div className="bg-white border border-emerald-900/15 rounded-2xl p-4 space-y-3 max-w-xs">
      <div className="flex items-center justify-between">
        <div>
          <p className="text-xs font-semibold text-emerald-950">{payeeName}</p>
          <p className="text-[11px] text-slate-500">UPI Collect · 28-Day EV Pass</p>
        </div>
        <span className="font-mono-tabular text-base font-bold text-emerald-800">₹{amountInr}</span>
      </div>

      {qrImageUrl ? (
        <div className="bg-white border border-slate-200 rounded-xl p-2 flex items-center justify-center">
          <img
            src={qrImageUrl}
            alt="UNIQRIDE UPI Payment QR Code"
            referrerPolicy="no-referrer"
            className="w-44 h-44 object-contain rounded-lg"
          />
        </div>
      ) : (
        <div className="bg-emerald-950/5 border border-emerald-900/15 rounded-xl p-4 flex flex-col items-center justify-center text-center">
          <div className="w-36 h-36 bg-white rounded-xl border border-emerald-900/10 flex flex-col items-center justify-center p-3">
            <QrCode className="w-24 h-24 text-emerald-950 stroke-[1.5]" />
            <span className="text-[10px] font-mono-tabular text-emerald-800 mt-1 truncate max-w-full">
              {upiId}
            </span>
          </div>
          <p className="text-[11px] text-slate-500 mt-2">
            Scan or pay via any UPI app to the ID below
          </p>
        </div>
      )}

      <div className="flex items-center justify-between gap-2 bg-emerald-950/5 px-3 py-2 rounded-xl">
        <span className="font-mono-tabular text-xs text-emerald-950 truncate">{upiId}</span>
        <button
          type="button"
          onClick={handleCopy}
          className="inline-flex items-center gap-1 text-xs font-medium text-emerald-800 hover:text-emerald-950 shrink-0"
        >
          {copied ? <Check className="w-3.5 h-3.5" /> : <Copy className="w-3.5 h-3.5" />}
          {copied ? 'Copied' : 'Copy'}
        </button>
      </div>
    </div>
  );
}
