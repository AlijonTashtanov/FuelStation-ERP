import { useId } from 'react';

/**
 * AZS ERP brand mark — ported verbatim from azs-erp-landing: a gas flame
 * (blue base → amber tip) inside a dark rounded badge with a gradient ring,
 * plus a live-pulse baseline. Identical artwork to public/azs-mark.svg (favicon).
 * Gradient ids are per-instance (useId) so multiple marks never collide.
 */
export function LogoMark({ size = 34 }: { size?: number }) {
  const uid = useId().replace(/:/g, '');
  const ring = `${uid}-ring`;
  const flame = `${uid}-flame`;
  return (
    <svg viewBox="0 0 64 64" width={size} height={size} aria-hidden="true" className="logo-mark">
      {/* Fixed flame — blue base → amber tip (swapped with azs-erp-landing,
          which now carries the warm gold). Constant across the app; only the
          "AZS"/"ERP" wordmark recolours per chrome. */}
      <defs>
        <linearGradient id={ring} x1="0" y1="64" x2="64" y2="0" gradientUnits="userSpaceOnUse">
          <stop offset="0" stopColor="#37b6ff" />
          <stop offset="1" stopColor="#ffb547" />
        </linearGradient>
        <linearGradient id={flame} x1="32" y1="54" x2="32" y2="10" gradientUnits="userSpaceOnUse">
          <stop offset="0" stopColor="#37b6ff" />
          <stop offset="0.55" stopColor="#7ec9ff" />
          <stop offset="1" stopColor="#ffb547" />
        </linearGradient>
      </defs>
      <rect x="2.5" y="2.5" width="59" height="59" rx="15" fill="#0c0f13" stroke={`url(#${ring})`} strokeWidth="2.5" />
      <path
        d="M32 11c1.9 7.6-7.6 11.4-7.6 20.9a7.6 7.6 0 0 0 15.2 0c0-3.8-1.9-5.7-1.9-5.7s5.7 1.9 5.7 7.6a13.3 13.3 0 1 1-26.6 0C16.8 22.4 28.2 20.5 32 11z"
        fill={`url(#${flame})`}
      />
      <path
        d="M13 52h10l3-5 5 8 4-6h16"
        fill="none"
        stroke={`url(#${ring})`}
        strokeWidth="2.4"
        strokeLinecap="round"
        strokeLinejoin="round"
        opacity="0.9"
      />
    </svg>
  );
}

export function LogoWordmark({
  size = 34,
  tagline = true,
  subtitle,
}: {
  size?: number;
  tagline?: boolean;
  /** Small product descriptor rendered under the wordmark (e.g. "Client Terminal"). */
  subtitle?: string;
}) {
  return (
    <span className="logo">
      <LogoMark size={size} />
      <span className="logo__text">
        <span className="logo__name">
          AZS<b>ERP</b>
        </span>
        {subtitle && <span className="logo__sub">{subtitle}</span>}
        {tagline && <span className="logo__tag">by silkwaylabs.uz</span>}
      </span>
    </span>
  );
}
