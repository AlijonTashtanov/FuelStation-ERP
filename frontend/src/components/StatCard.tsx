import type { ReactNode } from 'react';
import { Tooltip } from '@radix-ui/themes';
import AnimatedNumber from './AnimatedNumber';

interface Props {
  label: ReactNode;
  value: number;
  /** Render the figure (also used mid-ramp by the count-up). */
  format?: (n: number) => string;
  /** Accent hex — tints both the icon chip and (optionally) the value. */
  accent?: string;
  icon?: ReactNode;
  sub?: ReactNode;
  /** Colour the figure itself (e.g. red debt, green profit). */
  valueColor?: string;
  /** Count-up on change. Off for fast-changing live values. */
  animate?: boolean;
  title?: string;
  /** Rich hover description (Radix tooltip). Prefer over `title` for anything
   *  longer than a couple of words. */
  tooltip?: ReactNode;
}

export default function StatCard({
  label,
  value,
  format = (n) => Math.round(n).toLocaleString(),
  accent = '#6366f1',
  icon,
  sub,
  valueColor,
  animate = true,
  title,
  tooltip,
}: Props) {
  const card = (
    <div className="azs-kpi" title={title}>
      <div className="azs-kpi__head">
        {icon && (
          <span
            className="azs-kpi__chip"
            style={{ background: accent + '22', color: accent }}
          >
            {icon}
          </span>
        )}
        <span className="azs-kpi__label">{label}</span>
      </div>
      <div className="azs-kpi__value" style={valueColor ? { color: valueColor } : undefined}>
        {animate ? (
          <AnimatedNumber value={value} format={format} />
        ) : (
          format(value)
        )}
      </div>
      {sub != null && <div className="azs-kpi__sub">{sub}</div>}
    </div>
  );
  return tooltip ? (
    <Tooltip content={tooltip} delayDuration={500} style={{ maxWidth: 320 }}>
      {card}
    </Tooltip>
  ) : (
    card
  );
}
