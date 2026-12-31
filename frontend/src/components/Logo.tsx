import { useId } from 'react';

/**
 * Benzin ERP brand mark — the azs-erp flame and live-pulse baseline, but light on
 * a BURNING badge (the LPG app: a blue gas flame on a dark one), so the two apps
 * are told apart at a glance, down to a 16 px taskbar icon. Identical artwork to
 * public/azs-mark.svg (favicon, and the source of desktop/src-tauri/icons).
 * Gradient ids are per-instance (useId) so multiple marks never collide.
 */
export function LogoMark({ size = 34 }: { size?: number }) {
  const uid = useId().replace(/:/g, '');
  const badge = `${uid}-badge`;
  const flame = `${uid}-flame`;
  return (
    <svg viewBox="0 0 64 64" width={size} height={size} aria-hidden="true" className="logo-mark">
      {/* Constant across the app; only the "BENZIN"/"ERP" wordmark recolours
          per chrome. */}
      <defs>
        <linearGradient id={badge} x1="0" y1="64" x2="64" y2="0" gradientUnits="userSpaceOnUse">
          <stop offset="0" stopColor="#d42a00" />
          <stop offset="0.55" stopColor="#ff5a14" />
          <stop offset="1" stopColor="#ffa424" />
        </linearGradient>
        <linearGradient id={flame} x1="32" y1="54" x2="32" y2="10" gradientUnits="userSpaceOnUse">
          <stop offset="0" stopColor="#ffffff" />
          <stop offset="1" stopColor="#ffe9b0" />
        </linearGradient>
      </defs>
      <rect x="1" y="1" width="62" height="62" rx="15" fill={`url(#${badge})`} />
      <path
        d="M32 11c1.9 7.6-7.6 11.4-7.6 20.9a7.6 7.6 0 0 0 15.2 0c0-3.8-1.9-5.7-1.9-5.7s5.7 1.9 5.7 7.6a13.3 13.3 0 1 1-26.6 0C16.8 22.4 28.2 20.5 32 11z"
        fill={`url(#${flame})`}
      />
      <path
        d="M13 52h10l3-5 5 8 4-6h16"
        fill="none"
        stroke="#fff3dc"
        strokeWidth="2.4"
        strokeLinecap="round"
        strokeLinejoin="round"
        opacity="0.92"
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
          BENZIN<b>ERP</b>
        </span>
        {subtitle && <span className="logo__sub">{subtitle}</span>}
        {tagline && <span className="logo__tag">by silkwaylabs.uz</span>}
      </span>
    </span>
  );
}
