import { PRINT_CSS, type ReceiptData } from '@/components/Receipt';

type TFn = (key: string, opts?: Record<string, unknown>) => string;

interface ReceiptOpts {
  company: string;
  currency: string;
  t: TFn;
}

const num = (v: unknown) => Number(v) || 0;
const grp = (v: number) => Math.round(v).toString().replace(/\B(?=(\d{3})+(?!\d))/g, ' ');
const esc = (s: unknown) =>
  String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c] as string));

/** Build a self-contained HTML document for one receipt — mirrors the layout of
 *  <Receipt> (same classes + PRINT_CSS) so the new-tab/print output is identical
 *  to the in-app preview. */
export function buildReceiptHtml(data: ReceiptData, opts: ReceiptOpts): string {
  const { company, currency, t } = opts;
  const dt = new Date(data.soldAt);
  const p2 = (n: number) => String(n).padStart(2, '0');
  const dateStr = isNaN(dt.getTime())
    ? ''
    : `${p2(dt.getDate())}.${p2(dt.getMonth() + 1)}.${dt.getFullYear()} ${p2(dt.getHours())}:${p2(dt.getMinutes())}`;
  const ppl =
    num(data.pricePerLiter) > 0
      ? num(data.pricePerLiter)
      : num(data.liters) > 0
        ? num(data.amount) / num(data.liters)
        : 0;
  const checkNo = data.id != null ? String(data.id).padStart(6, '0') : null;

  const info = (label: string, value: string) =>
    `<div class="rcpt-info"><span class="rcpt-info-label">${esc(label)}:</span> <span class="rcpt-info-value">${esc(value)}</span></div>`;
  const row = (label: string, value: string) =>
    `<div class="rcpt-row"><span class="rcpt-row-label">${esc(label)}</span><span class="rcpt-row-value">${esc(value)}</span></div>`;

  const parts: string[] = [];
  parts.push(
    `<div class="rcpt-head"><div class="rcpt-company">${esc(company)}</div><div class="rcpt-sub">${esc(t('receipt.station'))}</div></div>`,
  );
  parts.push('<div class="rcpt-divider"></div>');
  parts.push(`<div class="rcpt-kind">${esc(t('receipt.title'))}</div>`);
  parts.push('<div class="rcpt-divider"></div>');
  if (checkNo) parts.push(info(t('receipt.checkNo'), `№${checkNo}`));
  parts.push(info(t('common.time'), dateStr));
  parts.push(info(t('menu.columns'), `№${data.columnNumber}`));
  if (data.operatorName) parts.push(info(t('common.operator'), data.operatorName));
  if (data.clientName) parts.push(info(t('common.client'), data.clientName));
  if (data.vehiclePlate) parts.push(info(t('common.plate'), data.vehiclePlate));
  parts.push('<div class="rcpt-divider"></div>');
  parts.push(row(t('common.liters'), `${num(data.liters).toFixed(2)} L`));
  parts.push(row(`${t('common.price')}/L`, `${grp(ppl)} ${currency}`));
  parts.push('<div class="rcpt-divider-solid"></div>');
  parts.push(
    `<div class="rcpt-total"><div class="rcpt-total-label">${esc(t('receipt.total'))}</div><div class="rcpt-total-amount">${grp(num(data.amount))}</div><div class="rcpt-total-cur">${esc(currency)}</div></div>`,
  );
  parts.push('<div class="rcpt-divider-solid"></div>');
  if (Array.isArray(data.payments) && data.payments.length > 1) {
    data.payments.forEach((p, i) =>
      parts.push(row(i === 0 ? t('common.payment') : '', `${t(`common.${p.method}`)}: ${grp(num(p.amount))} ${currency}`)),
    );
  } else if (data.paymentMethod) {
    parts.push(row(t('common.payment'), t(`common.${data.paymentMethod}`)));
  }
  parts.push('<div class="rcpt-divider"></div>');
  parts.push(
    `<div class="rcpt-foot"><div class="rcpt-thanks">${esc(t('receipt.thanks'))}</div>${checkNo ? `<div class="rcpt-id">#${checkNo}</div>` : ''}</div>`,
  );

  return `<!doctype html><html><head><meta charset="utf-8"><title>${esc(t('receipt.title'))} ${checkNo ? `№${checkNo}` : ''}</title><style>${PRINT_CSS}
    /* On-screen niceties (ignored by @media print): center the strip on a grey
       backdrop and offer a print button at the top. */
    @media screen {
      html, body { background: #f3f3f3; }
      .rcpt { margin: 16px auto; background: #fff; box-shadow: 0 2px 14px rgba(0,0,0,.18); }
      .rcpt-print-btn {
        display: block; margin: 16px auto 0; padding: 10px 22px; font-size: 14px;
        border: 0; border-radius: 8px; background: #111; color: #fff; cursor: pointer;
      }
    }
    @media print { .rcpt-print-btn { display: none; } }
  </style></head><body><div id="receipt-print" class="rcpt">${parts.join('')}</div><button class="rcpt-print-btn" onclick="window.print()">🖨 ${esc(t('receipt.print'))}</button></body></html>`;
}

/** Open the receipt in a NEW browser tab and trigger the print dialog. Returns
 *  false if the tab was blocked by a popup blocker. */
export function openReceiptInNewTab(data: ReceiptData, opts: ReceiptOpts): boolean {
  const html = buildReceiptHtml(data, opts);
  const w = window.open('', '_blank');
  if (!w) return false;
  w.document.open();
  w.document.write(html);
  w.document.close();
  // Auto-open the print dialog once laid out; the tab keeps showing the check.
  // `onload` after document.write can race, so also fall back to a short timer.
  // The on-screen "Print" button covers any case where both miss.
  let printed = false;
  const go = () => {
    if (printed) return;
    printed = true;
    try {
      w.focus();
      w.print();
    } catch {
      /* user can still hit the on-screen print button */
    }
  };
  w.onload = go;
  setTimeout(go, 400);
  return true;
}
