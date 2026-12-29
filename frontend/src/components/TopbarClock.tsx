import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';

/** Live premium clock for the topbar centre: "1-iyun 2026 | 21:48:12".
 *  Date is localized (uz/ru) via Intl; time is 24h with tabular digits so it
 *  never jitters as the numbers change. Ticks once a second. */
const two = (n: number) => String(n).padStart(2, '0');

export function TopbarClock() {
  const { i18n } = useTranslation();
  const [now, setNow] = useState(() => new Date());

  useEffect(() => {
    const id = setInterval(() => setNow(new Date()), 1000);
    return () => clearInterval(id);
  }, []);

  const locale = i18n.language === 'ru' ? 'ru-RU' : 'uz-UZ';
  let dateStr: string;
  try {
    dateStr = new Intl.DateTimeFormat(locale, {
      day: 'numeric',
      month: 'long',
      year: 'numeric',
    }).format(now);
  } catch {
    dateStr = new Intl.DateTimeFormat('en', { day: 'numeric', month: 'long', year: 'numeric' }).format(now);
  }
  // Trim CLDR noise so both locales read cleanly like "1-iyun 2026":
  // uz gives "1-iyun, 2026" (comma) and ru "1 июня 2026 г." (era suffix).
  dateStr = dateStr.replace(/,/g, '').replace(/\s*г\.?$/i, '').trim();
  const timeStr = `${two(now.getHours())}:${two(now.getMinutes())}:${two(now.getSeconds())}`;

  return (
    <div className="azs-clock" role="timer" aria-live="off" title={`${dateStr} · ${timeStr}`}>
      <span className="azs-clock__live" aria-hidden />
      <span className="azs-clock__date">{dateStr}</span>
      <span className="azs-clock__sep" aria-hidden />
      <span className="azs-clock__time">{timeStr}</span>
    </div>
  );
}
