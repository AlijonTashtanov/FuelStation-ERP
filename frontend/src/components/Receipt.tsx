import { useTranslation } from 'react-i18next';
import { useQuery } from '@tanstack/react-query';
import { Button, Dialog, Flex } from '@radix-ui/themes';
import { api } from '@/api/client';
import { useAuthStore } from '@/store/auth';
import { PrinterIcon } from '@/components/statIcons';

export interface ReceiptData {
  id?: string | number;
  soldAt: string | Date;
  columnNumber: number;
  liters: number;
  amount: number;
  pricePerLiter: number;
  paymentMethod?: string | null;
  /** Per-tender breakdown for split payments. When present (and >1 line), the
   *  receipt lists each tender + amount instead of a single payment line. */
  payments?: { method: string; amount: number }[] | null;
  operatorName?: string | null;
  clientName?: string | null;
  vehiclePlate?: string | null;
  reason?: string | null;
  lifetimeCounterL?: string | number | null;
}

interface SettingsLite {
  companyName?: string;
  currency?: string;
}

const num = (v: unknown) => Number(v) || 0;

/** Printable width. A "58mm" Xprinter (XP-58) prints ~48mm (384 dots @ 203dpi)
 *  — the @page MUST equal the driver's X48MM media, otherwise CUPS scales the
 *  whole receipt down to fit and it comes out small/distorted. */
const PAPER_MM = 48;
const RECEIPT_MM = 48;

/** Self-contained print CSS. Text fields are INLINE ("Label: value") so long
 *  values (date, names) wrap naturally instead of leaving weird gaps; numeric
 *  rows stay two-column; the total is centred-stacked so any amount fits the
 *  narrow paper. Does not rely on "background graphics". */
export const PRINT_CSS = `
  @page {
    size: ${PAPER_MM}mm auto;
    margin: 0;
  }
  * { margin: 0; padding: 0; box-sizing: border-box; }
  html, body { background: #fff; }
  body {
    font-family: ui-monospace, "Courier New", Courier, monospace;
    color: #000;
    font-size: 10pt;
  }

  .rcpt {
    width: ${RECEIPT_MM}mm;
    margin: 0 auto;
    /* On-screen preview: symmetric, centred — there is no print-head dead-zone
       on screen, so a single even padding keeps the strip balanced. The print
       override below shifts content right to clear the thermal head's left
       dead-zone. Units are mm only (no px) so the layout is DPI-independent. */
    padding: 6mm 3mm;
  }

  /* Thermal print: the head's printable window sits inside the 48mm media, with
     a dead-zone on the LEFT. One calibrated value (padding-left) clears it; the
     small right padding keeps the last characters off the right edge. If the
     printout sits too far left/right, adjust ONLY these two values on the real
     device — nothing else depends on them. */
  @media print {
    .rcpt {
      margin: 0;
      padding: 6mm 1mm 6mm 4mm;
    }
  }

  /* ── Header ── */
  .rcpt-head {
    text-align: center;
    padding-bottom: 3mm;
  }
  .rcpt-company {
    font-size: 14pt;
    font-weight: 700;
    text-transform: uppercase;
    letter-spacing: 1px;
    line-height: 1.2;
    word-break: break-word;
  }
  .rcpt-sub {
    font-size: 8pt;
    letter-spacing: 1px;
    margin-top: 2px;
    opacity: 0.75;
  }

  /* ── Divider ── */
  .rcpt-divider {
    border: none;
    border-top: 1px dashed #000;
    margin: 4px 0;
  }
  .rcpt-divider-solid {
    border: none;
    border-top: 2px solid #000;
    margin: 4px 0;
  }

  /* ── Check type label ── */
  .rcpt-kind {
    text-align: center;
    font-size: 8pt;
    font-weight: 700;
    letter-spacing: 3px;
    text-transform: uppercase;
    padding: 2px 0;
  }

  /* ── Info rows: inline "Label: value" that flows on one line and wraps at
     word boundaries (never mid-word) on the narrow roll. ── */
  .rcpt-info {
    font-size: 9pt;
    line-height: 1.5;
    overflow-wrap: break-word;
  }
  .rcpt-info-label { opacity: 0.7; }
  .rcpt-info-value { font-weight: 700; }

  /* ── Numeric rows ── */
  .rcpt-row {
    display: flex;
    justify-content: space-between;
    gap: 6px;
    font-size: 9pt;
    line-height: 1.8;
  }
  .rcpt-row-label { opacity: 0.75; }
  .rcpt-row-value {
    font-weight: 700;
    text-align: right;
    white-space: nowrap;
  }

  /* ── Total block ── */
  .rcpt-total {
    text-align: center;
    padding: 4mm 0;
    margin: 2mm 0;
  }
  .rcpt-total-label {
    font-size: 8pt;
    letter-spacing: 3px;
    text-transform: uppercase;
    opacity: 0.7;
    margin-bottom: 2px;
  }
  .rcpt-total-amount {
    font-size: 19pt;
    font-weight: 600;
    line-height: 1.1;
    letter-spacing: 0;
    white-space: nowrap;
  }
  .rcpt-total-cur {
    font-size: 9pt;
    font-weight: 500;
    letter-spacing: 2px;
    opacity: 0.75;
    margin-top: 1px;
  }

  /* ── Payment row ── */
  .rcpt-payment {
    display: flex;
    justify-content: space-between;
    font-size: 9pt;
    line-height: 1.8;
    margin-top: 1mm;
  }
  .rcpt-payment-label { opacity: 0.7; }
  .rcpt-payment-value { font-weight: 400; }

  /* ── Footer ── */
  .rcpt-foot {
    text-align: center;
    margin-top: 5mm;
    padding-top: 2mm;
  }
  .rcpt-thanks {
    font-size: 9pt;
    letter-spacing: 1px;
    opacity: 0.8;
  }
  .rcpt-id {
    font-size: 7pt;
    opacity: 0.4;
    margin-top: 3px;
    letter-spacing: 1px;
  }
`;

/** Print the rendered receipt via a hidden iframe — bypasses the page/modal
 *  entirely so thermal (Xprinter) output is reliable. */
function printReceipt() {
  const src = document.getElementById('receipt-print');
  if (!src) return;
  const frame = document.createElement('iframe');
  frame.setAttribute('aria-hidden', 'true');
  // Off-screen but with a REAL size (matching the paper width) so the content
  // lays out correctly — a 0×0 or mismatched iframe prints blank/wrong on some
  // thermal drivers.
  frame.style.cssText = `position:fixed;left:-10000px;top:0;width:${PAPER_MM}mm;height:600px;border:0;`;
  document.body.appendChild(frame);
  const win = frame.contentWindow;
  const doc = win?.document;
  if (!win || !doc) { frame.remove(); return; }

  let done = false;
  const cleanup = () => { if (!done) { done = true; frame.remove(); } };

  doc.open();
  doc.write(
    `<!doctype html><html><head><meta charset="utf-8"><style>${PRINT_CSS}</style></head><body>${src.outerHTML}</body></html>`,
  );
  doc.close();

  const go = () => {
    try {
      win.focus();
      win.onafterprint = cleanup; // remove only AFTER the dialog finishes
      win.print();
    } catch {
      cleanup();
      return;
    }
    // Fallback teardown in case onafterprint never fires (some browsers).
    setTimeout(cleanup, 60_000);
  };
  // Two RAFs ensure the cloned DOM is laid out before we print.
  if (doc.readyState === 'complete') requestAnimationFrame(() => requestAnimationFrame(go));
  else frame.onload = () => requestAnimationFrame(() => requestAnimationFrame(go));
}

/** A printable LPG fill receipt (kassa cheki). Reused by the Dashboard (shown
 *  when a fill completes) and the Sales table (per-row "print check"). The
 *  receipt body carries id="receipt-print" so the print stylesheet can isolate
 *  it from the rest of the page. */
export default function Receipt({
  open,
  onClose,
  data,
}: {
  open: boolean;
  onClose: () => void;
  data: ReceiptData | null;
}) {
  const { t } = useTranslation();
  // Header name comes from the active branch (fillials.name, resolved into the
  // auth session as user.fillialName) — NOT from settings. Currency still comes
  // from settings.
  const fillialName = useAuthStore((s) => s.user?.fillialName);
  const { data: settings } = useQuery<SettingsLite>({
    queryKey: ['settings'],
    queryFn: () => api.get('/settings').then((r) => r.data),
    staleTime: 5 * 60_000,
  });

  if (!data) return null;

  const currency = settings?.currency || "so'm";
  const company = fillialName || 'AZS';
  const dt = new Date(data.soldAt);
  const p2 = (n: number) => String(n).padStart(2, '0');
  const dateStr = isNaN(dt.getTime())
    ? ''
    : `${p2(dt.getDate())}.${p2(dt.getMonth() + 1)}.${dt.getFullYear()} ${p2(dt.getHours())}:${p2(dt.getMinutes())}`;
  // Group thousands with a space (UZS/RU convention: "17 920", not "17,920").
  const grp = (v: number) => Math.round(v).toString().replace(/\B(?=(\d{3})+(?!\d))/g, ' ');
  const money = (v: number) => `${grp(v)} ${currency}`;
  const checkNo = data.id != null ? String(data.id).padStart(6, '0') : null;
  // Fall back to amount ÷ litres when the per-liter price wasn't recorded
  // (pult / lost fills can carry 0) so the row never shows a bogus "0".
  const pplShown =
    num(data.pricePerLiter) > 0
      ? num(data.pricePerLiter)
      : num(data.liters) > 0
        ? num(data.amount) / num(data.liters)
        : 0;

  // Inline "Label: value" — flows on one line, wraps cleanly at spaces.
  const Info = ({ label, value }: { label: string; value: React.ReactNode }) => (
    <div className="rcpt-info">
      <span className="rcpt-info-label">{label}:</span>{' '}
      <span className="rcpt-info-value">{value}</span>
    </div>
  );
  // Two-column numeric row — short, right-aligned values only.
  const Row = ({ label, value }: { label: string; value: React.ReactNode }) => (
    <div className="rcpt-row">
      <span className="rcpt-row-label">{label}</span>
      <span className="rcpt-row-value">{value}</span>
    </div>
  );

  return (
    <Dialog.Root open={open} onOpenChange={(o) => !o && onClose()}>
      <Dialog.Content maxWidth="360px" className="receipt-dialog">
        <Dialog.Title style={{ position: 'absolute', width: 1, height: 1, overflow: 'hidden', clip: 'rect(0 0 0 0)' }}>
          {t('receipt.title')}
        </Dialog.Title>

        <div id="receipt-print" className="rcpt">
          <div className="rcpt-head">
            <div className="rcpt-company">{company}</div>
            <div className="rcpt-sub">{t('receipt.station')}</div>
          </div>

          <div className="rcpt-divider" />
          <div className="rcpt-kind">{t('receipt.title')}</div>
          <div className="rcpt-divider" />

          {checkNo && <Info label={t('receipt.checkNo')} value={`№${checkNo}`} />}
          <Info label={t('common.time')} value={dateStr} />
          <Info label={t('menu.columns')} value={`№${data.columnNumber}`} />
          {data.operatorName && <Info label={t('common.operator')} value={data.operatorName} />}
          {data.clientName && <Info label={t('common.client')} value={data.clientName} />}
          {data.vehiclePlate && <Info label={t('common.plate')} value={data.vehiclePlate} />}

          <div className="rcpt-divider" />

          <Row label={t('common.liters')} value={`${num(data.liters).toFixed(2)} L`} />
          <Row label={`${t('common.price')}/L`} value={money(pplShown)} />

          <div className="rcpt-divider-solid" />
          <div className="rcpt-total">
            <div className="rcpt-total-label">{t('receipt.total')}</div>
            <div className="rcpt-total-amount">{grp(num(data.amount))}</div>
            <div className="rcpt-total-cur">{currency}</div>
          </div>
          <div className="rcpt-divider-solid" />

          {Array.isArray(data.payments) && data.payments.length > 1 ? (
            data.payments.map((p, i) => (
              <Row
                key={i}
                label={i === 0 ? t('common.payment') : ''}
                value={`${t(`common.${p.method}`)}: ${grp(num(p.amount))} ${currency}`}
              />
            ))
          ) : data.paymentMethod ? (
            <Row label={t('common.payment')} value={t(`common.${data.paymentMethod}`)} />
          ) : null}

          <div className="rcpt-divider" />
         <div className="rcpt-foot">
  <div className="rcpt-thanks">{t('receipt.thanks')}</div>
  {checkNo && <div className="rcpt-id">#{checkNo}</div>}
</div>
        </div>

        <Flex gap="2" mt="3" justify="end" className="receipt-actions">
          <Dialog.Close>
            <Button variant="soft" color="gray">{t('common.close')}</Button>
          </Dialog.Close>
          {/* Chek chop etish tugmasi yashirilgan (`false &&`) — qayta yoqish uchun olib tashlang. */}
          {false && <Button onClick={printReceipt}><PrinterIcon size={16} /> {t('receipt.print')}</Button>}
        </Flex>
      </Dialog.Content>
    </Dialog.Root>
  );
}
