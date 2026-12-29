import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { fmtLongDate } from '@/utils/format';

/** Live premium clock for the topbar centre: "1-iyun 2026 | 21:48:12".
 *  Date is localized (uz/ru) by fmtLongDate; time is 24h with tabular digits so it
 *  never jitters as the numbers change. Ticks once a second. */
const two = (n: number) => String(n).padStart(2, '0');

export function TopbarClock() {
  const { i18n } = useTranslation();
  const [now, setNow] = useState(() => new Date());

  useEffect(() => {
    const id = setInterval(() => setNow(new Date()), 1000);
    return () => clearInterval(id);
  }, []);

  const dateStr = fmtLongDate(now, i18n.language);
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
