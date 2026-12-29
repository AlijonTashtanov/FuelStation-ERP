import { useState, useRef, useEffect, useMemo } from 'react';
import { Popover } from '@radix-ui/themes';

interface Option { value: string; label: string; }

interface SearchSelectProps {
  options: Option[];
  value?: string;
  onChange: (value: string) => void;
  placeholder?: string;
  searchPlaceholder?: string;
  disabled?: boolean;
  width?: number | string;
}

const stroke = (children: React.ReactNode, size = 14) => (
  <svg
    width={size}
    height={size}
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    strokeWidth="1.85"
    strokeLinecap="round"
    strokeLinejoin="round"
    aria-hidden
  >
    {children}
  </svg>
);
const ChevronIcon = () => stroke(<polyline points="6 9 12 15 18 9" />);
const CheckIcon = () => stroke(<polyline points="20 6 9 17 4 12" />, 16);
const XIcon = () => stroke(<><line x1="18" y1="6" x2="6" y2="18" /><line x1="6" y1="6" x2="18" y2="18" /></>);
const SearchIcon = () => stroke(<><circle cx="11" cy="11" r="7.5" /><line x1="21" y1="21" x2="16.8" y2="16.8" /></>, 15);

export function SearchSelect({
  options,
  value,
  onChange,
  placeholder = 'Tanlang...',
  searchPlaceholder = 'Qidirish...',
  disabled = false,
  width = '100%',
}: SearchSelectProps) {
  const [open, setOpen] = useState(false);
  const [search, setSearch] = useState('');
  const [hi, setHi] = useState(0); // keyboard-highlighted index
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);

  const selected = options.find((o) => o.value === value);
  /**
   * What the trigger shows. A value that is NOT in `options` still has to be
   * displayed: it is a REAL value that will be submitted (e.g. a vehicle plate
   * restored from a fill in progress, whose vehicle has since been renamed or
   * removed). Falling back to the placeholder made such a field look empty while
   * it silently carried a value — the operator could not see it, and could not
   * clear it either, because the ✕ was tied to `selected`.
   */
  const display = selected?.label ?? (value || '');

  const filtered = useMemo(
    () =>
      search.trim()
        ? options.filter((o) => o.label.toLowerCase().includes(search.toLowerCase()))
        : options,
    [options, search],
  );

  useEffect(() => {
    if (open) {
      setHi(0);
      const h = setTimeout(() => inputRef.current?.focus(), 30);
      return () => clearTimeout(h);
    }
    setSearch('');
  }, [open]);

  // Keep the highlighted row in view as the user arrows through the list.
  useEffect(() => {
    if (!open) return;
    const el = listRef.current?.querySelector(`[data-idx="${hi}"]`) as HTMLElement | null;
    el?.scrollIntoView({ block: 'nearest' });
  }, [hi, open]);

  const choose = (val: string) => {
    onChange(val);
    setOpen(false);
  };

  const onKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      setHi((h) => Math.min(h + 1, filtered.length - 1));
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      setHi((h) => Math.max(h - 1, 0));
    } else if (e.key === 'Enter') {
      e.preventDefault();
      const o = filtered[hi];
      if (o) choose(o.value);
    }
  };

  return (
    <Popover.Root open={open} onOpenChange={disabled ? undefined : setOpen}>
      <Popover.Trigger>
        <button
          type="button"
          className="azs-ss-trigger"
          data-disabled={disabled || undefined}
          style={{ width }}
        >
          <span className={'azs-ss-value' + (display ? '' : ' is-placeholder')}>
            {display || placeholder}
          </span>
          <span className="azs-ss-icons">
            {display && !disabled && (
              <span
                role="button"
                tabIndex={-1}
                aria-label="clear"
                className="azs-ss-clear"
                onClick={(e) => {
                  e.stopPropagation();
                  onChange('');
                }}
              >
                <XIcon />
              </span>
            )}
            <span className={'azs-ss-chevron' + (open ? ' is-open' : '')}>
              <ChevronIcon />
            </span>
          </span>
        </button>
      </Popover.Trigger>

      <Popover.Content
        className="azs-ss-panel"
        sideOffset={6}
        style={{ padding: 0, width: typeof width === 'number' ? width : 280 }}
        onOpenAutoFocus={(e) => e.preventDefault()}
      >
        <div className="azs-ss-search">
          <SearchIcon />
          <input
            ref={inputRef}
            className="azs-ss-input"
            placeholder={searchPlaceholder}
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            onKeyDown={onKeyDown}
          />
        </div>

        <div className="azs-ss-list" ref={listRef} role="listbox">
          {filtered.length === 0 ? (
            <div className="azs-ss-empty">Topilmadi</div>
          ) : (
            filtered.map((o, idx) => {
              const isSel = o.value === value;
              const isHi = idx === hi;
              return (
                <button
                  key={o.value}
                  type="button"
                  role="option"
                  aria-selected={isSel}
                  data-idx={idx}
                  className={
                    'azs-ss-option' + (isSel ? ' is-selected' : '') + (isHi ? ' is-active' : '')
                  }
                  onMouseEnter={() => setHi(idx)}
                  onClick={() => choose(o.value)}
                >
                  <span className="azs-ss-option-label">{o.label}</span>
                  {isSel && <CheckIcon />}
                </button>
              );
            })
          )}
        </div>
      </Popover.Content>
    </Popover.Root>
  );
}
