/* Compact colourful glyphs for KPI / stat cards. Stroke-only inline SVGs that
   inherit `color` from the chip, so a single set tints to any accent. */
type P = { size?: number };

const svg = (size: number, children: React.ReactNode) => (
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

export const MoneyIcon = ({ size = 17 }: P) =>
  svg(
    size,
    <>
      <rect x="2.5" y="6" width="19" height="12" rx="2.2" />
      <circle cx="12" cy="12" r="2.6" />
      <path d="M6 9.6v4.8M18 9.6v4.8" />
    </>,
  );

export const DropletIcon = ({ size = 17 }: P) =>
  svg(size, <path d="M12 3.2c4 4.6 6 7.6 6 10.6a6 6 0 0 1-12 0c0-3 2-6 6-10.6Z" />);

export const TrendUpIcon = ({ size = 17 }: P) =>
  svg(
    size,
    <>
      <path d="M3.5 16.5 9.5 10.5l3.2 3.2L21 5.5" />
      <path d="M21 10.5v-5h-5" />
    </>,
  );

export const TrendDownIcon = ({ size = 17 }: P) =>
  svg(
    size,
    <>
      <path d="M3.5 7.5 9.5 13.5l3.2-3.2L21 18.5" />
      <path d="M21 13.5v5h-5" />
    </>,
  );

export const TagIcon = ({ size = 17 }: P) =>
  svg(
    size,
    <>
      <path d="M3.5 11.5V4.5h7l9 9-7 7-9-9Z" />
      <circle cx="7.5" cy="8.5" r="1.2" />
    </>,
  );

export const BoxIcon = ({ size = 17 }: P) =>
  svg(
    size,
    <>
      <path d="M21 8 12 3.2 3 8v8l9 4.8 9-4.8V8Z" />
      <path d="M3.3 8 12 13l8.7-5M12 13v8" />
    </>,
  );

export const ReceiptIcon = ({ size = 17 }: P) =>
  svg(
    size,
    <>
      <path d="M5 21V4.5l2 1.4 2-1.4 2 1.4 2-1.4 2 1.4 2-1.4V21l-2-1.4-2 1.4-2-1.4-2 1.4-2-1.4-2 1.4Z" />
      <path d="M9 9h6M9 12.5h6" />
    </>,
  );

export const AlertIcon = ({ size = 17 }: P) =>
  svg(
    size,
    <>
      <path d="M12 3.5 22 20H2L12 3.5Z" />
      <path d="M12 10v4.2M12 17.2v.01" />
    </>,
  );

export const WalletIcon = ({ size = 17 }: P) =>
  svg(
    size,
    <>
      <path d="M3.5 7.5A2 2 0 0 1 5.5 5.5h12a1.5 1.5 0 0 1 1.5 1.5v.5" />
      <path d="M3.5 7.5v10A2 2 0 0 0 5.5 19.5h13a1.5 1.5 0 0 0 1.5-1.5V10a1.5 1.5 0 0 0-1.5-1.5H5.5" />
      <circle cx="16.5" cy="13.5" r="1.3" />
    </>,
  );

export const UsersIcon = ({ size = 17 }: P) =>
  svg(
    size,
    <>
      <circle cx="9" cy="8.2" r="3.3" />
      <path d="M2.6 19a6.4 6.4 0 0 1 12.8 0" />
      <path d="M16.2 5.6a3.3 3.3 0 0 1 0 6.2" />
      <path d="M21.5 19a6.3 6.3 0 0 0-3.8-5.8" />
    </>,
  );

export const UserIcon = ({ size = 17 }: P) =>
  svg(
    size,
    <>
      <circle cx="12" cy="8" r="3.6" />
      <path d="M5 20a7 7 0 0 1 14 0" />
    </>,
  );

export const CarIcon = ({ size = 17 }: P) =>
  svg(
    size,
    <>
      <path d="M3 13.5 4.7 8.7A2 2 0 0 1 6.6 7.3h10.8a2 2 0 0 1 1.9 1.4L21 13.5" />
      <path d="M3 13.5h18v4.2a1 1 0 0 1-1 1h-1.6a1 1 0 0 1-1-1v-1H6.6v1a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1Z" />
      <path d="M6.5 16h.01M17.5 16h.01" />
    </>,
  );

export const DocIcon = ({ size = 17 }: P) =>
  svg(
    size,
    <>
      <path d="M6 2.8h7l5 5v13.4H6Z" />
      <path d="M13 2.8V8h5" />
      <path d="M9 13h6M9 16.5h6" />
    </>,
  );

export const GaugeIcon = ({ size = 17 }: P) =>
  svg(
    size,
    <>
      <path d="M3.5 18a9 9 0 1 1 17 0" />
      <path d="M12 14.5 16 9.5" />
      <circle cx="12" cy="14.5" r="1.3" />
    </>,
  );

export const ShieldIcon = ({ size = 17 }: P) =>
  svg(
    size,
    <>
      <path d="M12 3 5 5.5V11c0 4.4 3 7.7 7 9 4-1.3 7-4.6 7-9V5.5Z" />
      <path d="M9.2 11.8 11.2 14l3.6-4" />
    </>,
  );

export const TrashIcon = ({ size = 17 }: P) =>
  svg(
    size,
    <>
      <path d="M4 6.5h16" />
      <path d="M9 6.5V4.6h6v1.9" />
      <path d="M6 6.5 6.8 20a1 1 0 0 0 1 .9h8.4a1 1 0 0 0 1-.9L18 6.5" />
      <path d="M10 10.5v6M14 10.5v6" />
    </>,
  );

export const ClockIcon = ({ size = 17 }: P) =>
  svg(
    size,
    <>
      <circle cx="12" cy="12" r="8.5" />
      <path d="M12 7.5V12l3 2" />
    </>,
  );

/* ── Action glyphs (buttons) ─────────────────────────────────────────────────
   Filled play/stop read better than outlines on solid CTAs; the rest are the
   same stroke family as above. */
const fsvg = (size: number, children: React.ReactNode) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="currentColor" aria-hidden>
    {children}
  </svg>
);

export const PlayIcon = ({ size = 15 }: P) =>
  fsvg(size, <path d="M8 5.14c0-.79.86-1.28 1.54-.86l11 6.86a1 1 0 0 1 0 1.72l-11 6.86A1 1 0 0 1 8 18.86V5.14Z" />);

export const StopIcon = ({ size = 15 }: P) =>
  fsvg(size, <rect x="6" y="6" width="12" height="12" rx="2.4" />);

export const PowerIcon = ({ size = 16 }: P) =>
  svg(size, <><path d="M12 3v9" /><path d="M6.4 6.9a8 8 0 1 0 11.2 0" /></>);

export const ResetIcon = ({ size = 16 }: P) =>
  svg(size, <><path d="M3 3v5h5" /><path d="M3.5 8.5a8 8 0 1 1-1.6 5.5" /></>);

export const PencilIcon = ({ size = 15 }: P) =>
  svg(size, <><path d="M15.2 5.4 18.6 8.8" /><path d="M4 20l1-4.2L16.2 4.6a1.8 1.8 0 0 1 2.5 0l.7.7a1.8 1.8 0 0 1 0 2.5L8.2 19 4 20Z" /></>);

export const PlusIcon = ({ size = 15 }: P) =>
  svg(size, <><path d="M12 5.5v13M5.5 12h13" /></>);

export const CheckIcon = ({ size = 15 }: P) =>
  svg(size, <polyline points="20 6.5 9 17.5 4 12.5" />);

export const XIcon = ({ size = 15 }: P) =>
  svg(size, <><path d="M18 6 6 18M6 6l12 12" /></>);

export const KeyIcon = ({ size = 15 }: P) =>
  svg(size, <><circle cx="8" cy="15.5" r="4.5" /><path d="m11.2 12.3 8.3-8.3" /><path d="m16.5 6.5 2.5 2.5" /><path d="m14.5 8.5 2 2" /></>);

export const WrenchIcon = ({ size = 16 }: P) =>
  svg(size, <path d="M15.8 7.4a3.9 3.9 0 0 1-5 5L5.4 17.8a2 2 0 1 0 2.8 2.8l5.4-5.4a3.9 3.9 0 0 0 5-5l-2.5 2.5-2.3-.2-.2-2.3 2.5-2.5a3.9 3.9 0 0 0-.3.7Z" />);

export const ClipboardIcon = ({ size = 16 }: P) =>
  svg(size, <><rect x="6" y="4.5" width="12" height="16.5" rx="2" /><path d="M9.5 4.5V4a1.5 1.5 0 0 1 1.5-1.5h2A1.5 1.5 0 0 1 14.5 4v.5a1 1 0 0 1-1 1h-3a1 1 0 0 1-1-1Z" /><path d="M9.5 11h5M9.5 14.5h5" /></>);

export const PauseIcon = ({ size = 15 }: P) =>
  fsvg(size, <><rect x="6" y="5" width="3.6" height="14" rx="1.2" /><rect x="14.4" y="5" width="3.6" height="14" rx="1.2" /></>);

export const LogInIcon = ({ size = 16 }: P) =>
  svg(size, <><path d="M15 3.5h3a2 2 0 0 1 2 2v13a2 2 0 0 1-2 2h-3" /><polyline points="10 16.5 14.5 12 10 7.5" /><path d="M14.5 12H4" /></>);

export const LogOutIcon = ({ size = 16 }: P) =>
  svg(size, <><path d="M9 3.5H6a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2h3" /><polyline points="15.5 16.5 20 12 15.5 7.5" /><path d="M20 12H9.5" /></>);

export const PrinterIcon = ({ size = 16 }: P) =>
  svg(size, <><polyline points="6.5 9 6.5 3 17.5 3 17.5 9" /><path d="M6.5 17.5H5a2 2 0 0 1-2-2v-3.5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2V15.5a2 2 0 0 1-2 2h-1.5" /><rect x="6.5" y="14" width="11" height="6.5" rx="1.5" /></>);

export const ArrowLeftIcon = ({ size = 16 }: P) =>
  svg(size, <><path d="M11 18.5 4.5 12 11 5.5" /><path d="M4.5 12H19.5" /></>);
