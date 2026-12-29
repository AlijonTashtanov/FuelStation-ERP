import { useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Popover } from '@radix-ui/themes';

export interface DateRange {
  from: string; // canonical "YYYY-MM-DD HH:mm:ss"
  to: string;
}

// ── date helpers (date-only; the clock is hidden but full-day boundaries are
//    still stored so backend range filters stay correct) ──────────────────────
function fmtLocal(d: Date) {
  const tz = d.getTimezoneOffset() * 60000;
  return new Date(d.getTime() - tz).toISOString().slice(0, 19).replace('T', ' ');
}
function parseLocal(s: string): Date {
  if (!s) return new Date();
  const [datePart, timePart] = s.replace('T', ' ').split(' ');
  const [y, mo, d] = datePart.split('-').map(Number);
  const [h, mi, se] = (timePart ?? '00:00:00').split(':').map(Number);
  const dt = new Date(y, (mo || 1) - 1, d || 1, h || 0, mi || 0, se || 0);
  return isNaN(dt.getTime()) ? new Date() : dt;
}
/** "YYYY-MM-DD" — locale-independent, the format operators asked for (the
 *  Uzbek `Intl` short-month renders "2025 M05 17", which is hard to read). */
function fmtYmd(d: Date): string {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}
function startOfDay(d: Date) { const x = new Date(d); x.setHours(0, 0, 0, 0); return x; }
function endOfDay(d: Date) { const x = new Date(d); x.setHours(23, 59, 59, 999); return x; }
function dOnly(d: Date) { return new Date(d.getFullYear(), d.getMonth(), d.getDate()); }
function sameDay(a: Date, b: Date) {
  return a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();
}

/** Canonical value → "YYYY-MM-DD" for any consumer that still wants a bare date. */
export function toInputFormat(s: string): string {
  return s ? s.slice(0, 10) : s;
}
/** Normalize a URL param / bare date back into canonical "YYYY-MM-DD HH:mm:ss". */
export function fromInputFormat(s: string): string {
  if (!s) return s;
  const t = s.replace('T', ' ');
  if (t.length === 10) return t + ' 00:00:00';
  if (t.length === 16) return t + ':00';
  return t.slice(0, 19);
}

export type DateRangePreset = 'day' | 'week' | 'month' | 'year';

export function presetRange(preset: DateRangePreset): DateRange {
  const to = new Date();
  const from = new Date();
  from.setHours(0, 0, 0, 0);
  if (preset === 'week') from.setDate(from.getDate() - 7);
  if (preset === 'month') from.setMonth(from.getMonth() - 1);
  if (preset === 'year') from.setFullYear(from.getFullYear() - 1);
  to.setHours(23, 59, 59, 999);
  return { from: fmtLocal(from), to: fmtLocal(to) };
}

/**
 * Clamp a range to the owner's history floor (`min`, canonical local
 * "YYYY-MM-DD HH:mm:ss" from the station policy — see useStationPolicy). `from`
 * never precedes the floor; a range that fell entirely before it collapses to
 * the floor's day. No floor → the range is returned as is.
 */
export function clampRange(r: DateRange, min?: string | null): DateRange {
  if (!min) return r;
  const floor = parseLocal(min);
  if (parseLocal(r.from) >= floor) return r;
  const to = parseLocal(r.to);
  return { from: fmtLocal(floor), to: to < floor ? fmtLocal(endOfDay(floor)) : r.to };
}

/** Which preset `r` is — compared against the presets AS CLAMPED by `min`, so a
 *  preset the floor shortened still lights up. */
export function detectPreset(r: DateRange, min?: string | null): DateRangePreset | null {
  for (const p of ['day', 'week', 'month', 'year'] as const) {
    const exp = clampRange(presetRange(p), min);
    if (exp.from === r.from && exp.to === r.to) return p;
  }
  return null;
}

const ICON = {
  cal: (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" width="15" height="15" aria-hidden>
      <rect x="3" y="4" width="18" height="18" rx="2.5" />
      <path d="M16 2v4M8 2v4M3 10h18" />
    </svg>
  ),
  chevron: (
    <svg viewBox="0 0 12 12" width="11" height="11" aria-hidden>
      <path d="M3 5l3 3 3-3" stroke="currentColor" strokeWidth="1.5" fill="none" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  ),
};
// 24-hour time is a hard requirement here — native <input type="time"> follows
// the OS/browser locale and may render AM/PM, so we use plain selects instead.
const HH24 = Array.from({ length: 24 }, (_, i) => String(i).padStart(2, '0'));
const MM60 = Array.from({ length: 60 }, (_, i) => String(i).padStart(2, '0'));

function TimeSelect({ value, onChange }: { value: string; onChange: (v: string) => void }) {
  const [h, m] = value.split(':');
  return (
    <span className="azs-cal-time">
      <select value={h} onChange={(e) => onChange(`${e.target.value}:${m}`)}>
        {HH24.map((x) => <option key={x} value={x}>{x}</option>)}
      </select>
      <span className="azs-cal-time-sep">:</span>
      <select value={m} onChange={(e) => onChange(`${h}:${e.target.value}`)}>
        {MM60.map((x) => <option key={x} value={x}>{x}</option>)}
      </select>
    </span>
  );
}

const Caret = ({ d }: { d: string }) => (
  <svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
    <path d={d} />
  </svg>
);

export default function DateRangePicker({
  value,
  onChange,
  leading,
  min,
}: {
  value: DateRange;
  onChange: (r: DateRange) => void;
  /** Optional page-specific fast filter rendered BEFORE the built-in presets
   *  (e.g. Sales' «Joriy smena»). The page owns its meaning and active state. */
  leading?: { label: string; active: boolean; onClick: () => void };
  /** Owner's history floor (canonical local datetime, from useStationPolicy):
   *  presets are clamped to it, earlier days are disabled in the calendar and
   *  a hint says why. The page passes its (already clamped) range as `value`. */
  min?: string | null;
}) {
  const { t, i18n } = useTranslation();
  const locale = i18n.language === 'ru' ? 'ru' : 'uz';
  const active = detectPreset(value, min);
  const minDay = min ? dOnly(parseLocal(min)) : null;
  const presets: { key: DateRangePreset; label: string }[] = [
    { key: 'day', label: t('common.today') },
    { key: 'week', label: t('common.week') },
    { key: 'month', label: t('common.month') },
    { key: 'year', label: t('common.year') },
  ];

  const from = dOnly(parseLocal(value.from));
  const to = dOnly(parseLocal(value.to));
  // Time-of-day for each bound ("HH:mm"). Kept when the operator picks new
  // days; presets reset them to the full day. The `to` minute is stored as
  // HH:mm:59 so an inclusive backend BETWEEN covers the whole minute.
  const fromTime = value.from?.slice(11, 16) || '00:00';
  const toTime = value.to?.slice(11, 16) || '23:59';
  const setTimes = (ft: string, tt: string) =>
    onChange({
      from: `${value.from.slice(0, 10)} ${ft || '00:00'}:00`,
      to: `${value.to.slice(0, 10)} ${tt || '23:59'}:59`,
    });

  const [open, setOpen] = useState(false);
  const [pending, setPending] = useState<Date | null>(null);
  const [month, setMonth] = useState<Date>(() => new Date(from.getFullYear(), from.getMonth(), 1));

  // On open: clear any half-made selection and jump the calendar to the
  // current "from" month.
  useEffect(() => {
    if (open) {
      setPending(null);
      setMonth(new Date(from.getFullYear(), from.getMonth(), 1));
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  const timeSuffix = fromTime !== '00:00' || toTime !== '23:59' ? ` · ${fromTime}–${toTime}` : '';
  const label = (sameDay(from, to) ? fmtYmd(from) : `${fmtYmd(from)} – ${fmtYmd(to)}`) + timeSuffix;
  const monthTitle = useMemo(
    () => new Intl.DateTimeFormat(locale, { month: 'long', year: 'numeric' }).format(month),
    [locale, month],
  );
  const weekdays = useMemo(() => {
    const wd = new Intl.DateTimeFormat(locale, { weekday: 'short' });
    return Array.from({ length: 7 }, (_, i) => wd.format(new Date(2024, 0, 1 + i))); // Mon-first
  }, [locale]);

  // 6-week grid (Monday-first) covering the displayed month.
  const days = useMemo(() => {
    const monthStart = new Date(month.getFullYear(), month.getMonth(), 1);
    const firstDow = (monthStart.getDay() + 6) % 7;
    const gridStart = new Date(monthStart);
    gridStart.setDate(1 - firstDow);
    return Array.from({ length: 42 }, (_, i) => {
      const d = new Date(gridStart);
      d.setDate(gridStart.getDate() + i);
      return d;
    });
  }, [month]);
  const today = dOnly(new Date());

  const commit = (a: Date, b: Date) => {
    const s = a <= b ? a : b;
    const e = a <= b ? b : a;
    // Preserve the chosen times across day picks (full day when untouched).
    onChange({ from: `${fmtYmd(s)} ${fromTime}:00`, to: `${fmtYmd(e)} ${toTime}:59` });
  };
  const onDay = (day: Date) => {
    if (!pending) {
      setPending(day);
    } else {
      commit(pending, day);
      setPending(null);
      setOpen(false);
    }
  };
  const shift = (years: number, months: number) =>
    setMonth(new Date(month.getFullYear() + years, month.getMonth() + months, 1));

  return (
    <div className="azs-daterange">
      <div className="azs-daterange__presets" role="group">
        {leading && (
          <button
            type="button"
            className={'azs-daterange__preset' + (leading.active ? ' is-active' : '')}
            onClick={leading.onClick}
          >
            {leading.label}
          </button>
        )}
        {presets.map((p) => (
          <button
            key={p.key}
            type="button"
            className={'azs-daterange__preset' + (active === p.key ? ' is-active' : '')}
            onClick={() => onChange(clampRange(presetRange(p.key), min))}
          >
            {p.label}
          </button>
        ))}
      </div>

      <Popover.Root open={open} onOpenChange={setOpen}>
        <Popover.Trigger>
          <button type="button" className="azs-cal-trigger" data-open={open || undefined} aria-haspopup="dialog">
            <span className="cal-ico">{ICON.cal}</span>
            <span className="azs-cal-label">{label}</span>
            <span className="cal-chevron">{ICON.chevron}</span>
          </button>
        </Popover.Trigger>

        <Popover.Content
          className="azs-cal-panel"
          align="start"
          sideOffset={6}
          onOpenAutoFocus={(e) => e.preventDefault()}
        >
          <div className="azs-cal-nav">
            <div className="azs-cal-nav-group">
              <button type="button" className="azs-cal-navbtn" onClick={() => shift(-1, 0)} aria-label="prev year" title={t('common.year')}>
                <Caret d="M11 18 5 12 11 6 M18 18 12 12 18 6" />
              </button>
              <button type="button" className="azs-cal-navbtn" onClick={() => shift(0, -1)} aria-label="prev month">
                <Caret d="M15 18 9 12 15 6" />
              </button>
            </div>
            <span className="azs-cal-title">{monthTitle}</span>
            <div className="azs-cal-nav-group">
              <button type="button" className="azs-cal-navbtn" onClick={() => shift(0, 1)} aria-label="next month">
                <Caret d="M9 18 15 12 9 6" />
              </button>
              <button type="button" className="azs-cal-navbtn" onClick={() => shift(1, 0)} aria-label="next year" title={t('common.year')}>
                <Caret d="M13 18 19 12 13 6 M6 18 12 12 6 6" />
              </button>
            </div>
          </div>

          <div className="azs-cal-grid azs-cal-wdrow">
            {weekdays.map((w, i) => (
              <div key={i} className="azs-cal-wd">{w}</div>
            ))}
          </div>

          <div className="azs-cal-grid">
            {days.map((d, i) => {
              const inMonth = d.getMonth() === month.getMonth();
              const within = !pending && d >= from && d <= to;
              const isStart = !pending && sameDay(d, from);
              const isEnd = !pending && sameDay(d, to);
              const isPending = !!pending && sameDay(d, pending);
              const endpoint = isStart || isEnd || isPending;
              const isToday = sameDay(d, today);
              // Days before the owner's floor can't be picked (the backend
              // would clamp them anyway — this just says so up front).
              const disabled = !!minDay && d < minDay;
              return (
                <button
                  key={i}
                  type="button"
                  disabled={disabled}
                  onClick={() => onDay(d)}
                  className={
                    'azs-cal-day' +
                    (endpoint ? ' is-endpoint' : within ? ' is-within' : '') +
                    (!inMonth && !endpoint && !within ? ' is-out' : '') +
                    (isToday && !endpoint ? ' is-today' : '')
                  }
                >
                  {d.getDate()}
                </button>
              );
            })}
          </div>

          <div className="azs-cal-times">
            <label>
              <span>{t('common.from')}</span>
              <TimeSelect value={fromTime} onChange={(v) => setTimes(v, toTime)} />
            </label>
            <label>
              <span>{t('common.to')}</span>
              <TimeSelect value={toTime} onChange={(v) => setTimes(fromTime, v)} />
            </label>
          </div>

          {pending && <div className="azs-cal-hint">{t('common.pickEndDate')}</div>}
        </Popover.Content>
      </Popover.Root>

      {minDay && (
        <div className="azs-daterange__hint">
          {t('common.historyLimitedFrom', { date: fmtYmd(minDay) })}
        </div>
      )}
    </div>
  );
}
