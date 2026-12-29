import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { TextField } from '@radix-ui/themes';

/** "1500000" → "1,500,000", "1234.5" → "1,234.5", keeps a leading "-". */
function group(s: string): string {
  if (s === '' || s === '-') return s;
  const neg = s.startsWith('-');
  const body = neg ? s.slice(1) : s;
  const dot = body.indexOf('.');
  const int = dot < 0 ? body : body.slice(0, dot);
  const frac = dot < 0 ? '' : body.slice(dot); // includes the "."
  return (neg ? '-' : '') + int.replace(/\B(?=(\d{3})+(?!\d))/g, ',') + frac;
}

/** Strip everything except digits, ONE dot, and an optional leading "-".
 *  With `nonNegative`, the "-" is dropped too so the value can't go below 0. */
function clean(s: string, nonNegative?: boolean): string {
  const neg = !nonNegative && s.trimStart().startsWith('-');
  let r = s.replace(/[^\d.]/g, '');
  const firstDot = r.indexOf('.');
  if (firstDot >= 0) r = r.slice(0, firstDot + 1) + r.slice(firstDot + 1).replace(/\./g, '');
  return (neg ? '-' : '') + r;
}

const toRaw = (v: unknown) => (v === '' || v == null ? '' : String(v));
const toNum = (v: unknown) => (v === '' || v == null ? 0 : Number(v));

type Props = Omit<React.ComponentProps<typeof TextField.Root>, 'value' | 'onChange' | 'type'> & {
  value: number | string | null | undefined;
  onChange: (value: number) => void;
  /** When set, the "-" sign is rejected so the value can never go negative. */
  nonNegative?: boolean;
};

/**
 * Numeric input with thousands grouping ("1,500,000") that can also be CLEARED.
 *
 * Renders as a TEXT field (number inputs can't display separators), keeps the
 * raw digits locally so the field can be emptied (Backspace → value 0) and
 * decimals/negatives typed freely, and shows them grouped. The caret is kept in
 * place across re-grouping so editing the middle of a big number doesn't jump.
 * `onChange` always emits a plain number (0 when empty).
 */
export default function NumberField({ value, onChange, nonNegative, ...rest }: Props) {
  const [raw, setRaw] = useState(() => toRaw(value));
  const ref = useRef<HTMLInputElement>(null);
  const caretDigits = useRef<number | null>(null);

  // Re-sync from the parent only when its numeric value differs from what's on
  // screen — so an empty field (value 0) stays empty and "12." survives.
  // NEVER while the operator is typing in THIS field: derived value props
  // (e.g. a tonne field computed back from rounded litres) would otherwise
  // fight the keystrokes and snap the text mid-entry. The field re-syncs on
  // blur instead (see onBlur below), showing the normalised value once
  // typing is done.
  useEffect(() => {
    if (document.activeElement === ref.current) return;
    if (toNum(raw) !== toNum(value)) setRaw(toRaw(value));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [value]);

  // Restore the caret to the same digit-offset after grouping reflows the text.
  useLayoutEffect(() => {
    if (caretDigits.current == null || !ref.current) return;
    const display = group(raw);
    let count = 0;
    let idx = 0;
    for (; idx < display.length && count < caretDigits.current; idx++) {
      if (/\d/.test(display[idx])) count++;
    }
    ref.current.setSelectionRange(idx, idx);
    caretDigits.current = null;
  }, [raw]);

  return (
    <TextField.Root
      ref={ref}
      inputMode="decimal"
      value={group(raw)}
      onChange={(e) => {
        const el = e.target;
        const sel = el.selectionStart ?? el.value.length;
        // digits before the caret in the grouped string → restore target
        caretDigits.current = (el.value.slice(0, sel).match(/\d/g) || []).length;
        const r = clean(el.value, nonNegative);
        setRaw(r);
        onChange(r === '' || r === '-' ? 0 : Number(r));
      }}
      onBlur={() => {
        // Typing is done — adopt the parent's (possibly normalised) value.
        if (toNum(raw) !== toNum(value)) setRaw(toRaw(value));
      }}
      {...rest}
    />
  );
}
