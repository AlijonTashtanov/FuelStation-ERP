/* Colorful line icons for the sidebar nav. Each route gets a distinct accent
   hue that survives the active/hover state (the SVG keeps its own `color`, so
   the colour reads against any chrome preset — light or dark). Stroke-only,
   static SVGs — no animation, no runtime cost. */
import type { CSSProperties } from 'react';

type IconProps = { size?: number; style?: CSSProperties; className?: string };

const base = (size: number): React.SVGProps<SVGSVGElement> => ({
  width: size,
  height: size,
  viewBox: '0 0 24 24',
  fill: 'none',
  stroke: 'currentColor',
  strokeWidth: 1.75,
  strokeLinecap: 'round',
  strokeLinejoin: 'round',
  'aria-hidden': true,
});

const make =
  (path: React.ReactNode) =>
  ({ size = 18, style, className }: IconProps) => (
    <svg {...base(size)} style={style} className={className}>
      {path}
    </svg>
  );

const Dashboard = make(
  <>
    <path d="M3 10.8 12 3.5l9 7.3" />
    <path d="M5 9.6V20.5h14V9.6" />
    <path d="M9.5 20.5v-5.5h5v5.5" />
  </>,
);
const Sales = make(
  <>
    <rect x="2.5" y="6" width="19" height="12" rx="2.2" />
    <circle cx="12" cy="12" r="2.6" />
    <path d="M6 9.6v4.8M18 9.6v4.8" />
  </>,
);
const Shifts = make(
  <>
    <circle cx="12" cy="12" r="8.4" />
    <path d="M12 7.4V12l3.2 2" />
  </>,
);
const Attendance = make(
  <>
    <path d="m14.5 11.4 2 2 4-4" />
    <circle cx="9" cy="8" r="3.4" />
    <path d="M3 20a6 6 0 0 1 12 0" />
  </>,
);
const Clients = make(
  <>
    <circle cx="9" cy="8.2" r="3.3" />
    <path d="M2.6 20a6.4 6.4 0 0 1 12.8 0" />
    <path d="M16.2 5.6a3.3 3.3 0 0 1 0 6.2" />
    <path d="M21.5 20a6.3 6.3 0 0 0-3.8-5.8" />
  </>,
);
const Refuels = make(
  <>
    <path d="M5 21V5a2 2 0 0 1 2-2h5a2 2 0 0 1 2 2v16" />
    <path d="M3.5 21h13" />
    <path d="M7.5 8.5h5" />
    <path d="M14 9.5h2.6l2 2V17a1.6 1.6 0 0 0 3.2 0v-6l-3-3" />
  </>,
);
const Contracts = make(
  <>
    <path d="M14 3v5h5" />
    <path d="M14 3H6.5A1.5 1.5 0 0 0 5 4.5v15A1.5 1.5 0 0 0 6.5 21h11a1.5 1.5 0 0 0 1.5-1.5V8z" />
    <path d="M8.5 13h7M8.5 16.5h4.5" />
  </>,
);
const Expenses = make(
  <>
    <path d="M3.5 7.5 9.5 13l3.2-3.2L21 18" />
    <path d="M21 13.5V18h-4.5" />
  </>,
);
const Tank = make(
  <>
    <path d="M12 3.2c4 4.6 6 7.6 6 10.6a6 6 0 0 1-12 0c0-3 2-6 6-10.6Z" />
    <path d="M9.3 14.2a2.7 2.7 0 0 0 2.7 2.7" />
  </>,
);
const Fuel = make(
  <>
    <path d="M7 7.5h9l2.5 2.5v9a1.5 1.5 0 0 1-1.5 1.5H7A1.5 1.5 0 0 1 5.5 19V9A1.5 1.5 0 0 1 7 7.5Z" />
    <path d="M8 7.5v-4h5v4" />
    <path d="M9 12l6 5M15 12l-6 5" />
  </>,
);
const Statistics = make(
  <>
    <path d="M3.5 21h17" />
    <rect x="5" y="11.5" width="3.2" height="6" rx="0.6" />
    <rect x="10.4" y="6.5" width="3.2" height="11" rx="0.6" />
    <rect x="15.8" y="14" width="3.2" height="3.5" rx="0.6" />
  </>,
);
const Columns = make(
  <>
    <path d="M5 21v-6M5 11V3M12 21v-9M12 8V3M19 21v-4M19 13V3" />
    <circle cx="5" cy="13" r="2" />
    <circle cx="12" cy="6" r="2" />
    <circle cx="19" cy="15" r="2" />
  </>,
);
const Users = make(
  <>
    <circle cx="12" cy="12" r="9" />
    <circle cx="12" cy="10" r="3" />
    <path d="M6.4 18.5a6 6 0 0 1 11.2 0" />
  </>,
);
const Roles = make(
  <>
    <path d="M12 3.2 19 6v5c0 4.4-3 7.4-7 8.9-4-1.5-7-4.5-7-8.9V6Z" />
    <path d="m9 11.8 2 2 4-4" />
  </>,
);
const Requests = make(
  <>
    <path d="M8 3.5h8a1.5 1.5 0 0 1 1.5 1.5v14.5l-3-2-2.5 2-2.5-2-3 2V5A1.5 1.5 0 0 1 8 3.5Z" />
    <path d="M9.5 8h5M9.5 11.5h5" />
  </>,
);
const Settings = make(
  <>
    <circle cx="12" cy="12" r="3.1" />
    <path d="M12 2.5v3M12 18.5v3M2.5 12h3M18.5 12h3M5.2 5.2l2.1 2.1M16.7 16.7l2.1 2.1M18.8 5.2l-2.1 2.1M7.3 16.7l-2.1 2.1" />
  </>,
);
const Audit = make(
  <>
    <path d="M8 4.5h11M8 9.5h11M8 14.5h11M8 19.5h11" />
    <path d="M3.6 4.5h.01M3.6 9.5h.01M3.6 14.5h.01M3.6 19.5h.01" />
  </>,
);

export interface NavIconDef {
  color: string;
  Icon: (p: IconProps) => JSX.Element;
}

/** Route → { accent colour, icon }. Hues are picked to stay legible on both
 *  the light default chrome and the dark chrome presets. */
export const NAV_ICONS: Record<string, NavIconDef> = {
  '/dashboard': { color: '#0ea5e9', Icon: Dashboard },
  '/sales': { color: '#10b981', Icon: Sales },
  '/shifts': { color: '#8b5cf6', Icon: Shifts },
  '/attendance': { color: '#14b8a6', Icon: Attendance },
  '/clients': { color: '#6366f1', Icon: Clients },
  '/refuels': { color: '#f59e0b', Icon: Refuels },
  '/contracts': { color: '#06b6d4', Icon: Contracts },
  '/expenses': { color: '#f43f5e', Icon: Expenses },
  '/requests': { color: '#ec4899', Icon: Requests },
  '/tank': { color: '#3b82f6', Icon: Tank },
  '/statistics': { color: '#d946ef', Icon: Statistics },
  '/fuel': { color: '#22c55e', Icon: Fuel },
  '/columns': { color: '#fb923c', Icon: Columns },
  '/users': { color: '#38bdf8', Icon: Users },
  '/roles': { color: '#34d399', Icon: Roles },
  '/settings': { color: '#c084fc', Icon: Settings },
  '/audit': { color: '#fbbf24', Icon: Audit },
};
