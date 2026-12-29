import { QRCodeSVG } from 'qrcode.react';

// Telegram logo (blue circle + white plane) for the QR center — data URI, no
// external request (CSP-safe).
const TG_LOGO =
  'data:image/svg+xml;charset=utf-8,' +
  encodeURIComponent(
    `<svg xmlns="http://www.w3.org/2000/svg" width="240" height="240" viewBox="0 0 240 240">` +
      `<circle cx="120" cy="120" r="120" fill="#229ED9"/>` +
      `<path fill="#ffffff" d="M168.9 76.2l-19.6 92.5c-1.5 6.5-5.3 8.1-10.8 5.1l-29.8-22-14.4 13.8c-1.6 1.6-2.9 2.9-6 2.9l2.1-30.3 55.1-49.8c2.4-2.1-.5-3.3-3.7-1.2l-68.1 42.9-29.3-9.2c-6.4-2-6.5-6.4 1.3-9.5l114.6-44.2c5.3-1.9 9.9 1.3 8.2 9.4z"/></svg>`,
  );

/** The Telegram mark (blue circle + white plane) as an inline SVG — reusable for
 *  buttons / headers. CSP-safe (no external request). */
export function TelegramGlyph({ size = 18 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 240 240" aria-hidden style={{ flexShrink: 0 }}>
      <circle cx="120" cy="120" r="120" fill="#229ED9" />
      <path fill="#fff" d="M168.9 76.2l-19.6 92.5c-1.5 6.5-5.3 8.1-10.8 5.1l-29.8-22-14.4 13.8c-1.6 1.6-2.9 2.9-6 2.9l2.1-30.3 55.1-49.8c2.4-2.1-.5-3.3-3.7-1.2l-68.1 42.9-29.3-9.2c-6.4-2-6.5-6.4 1.3-9.5l114.6-44.2c5.3-1.9 9.9 1.3 8.2 9.4z" />
    </svg>
  );
}

/**
 * Premium QR card for a Telegram deep-link: a brand-blue gradient ring + glow
 * around a crisp white card, with the Telegram logo in the center. Uses
 * qrcode.react (pure inline SVG → reliable + CSP-safe). High error-correction
 * (level H) so the center logo doesn't break scanning.
 */
export function TelegramQR({ value, size = 188 }: { value: string; size?: number }) {
  return (
    <div className="azs-qrcard">
      <div className="azs-qrcard-inner">
        <QRCodeSVG
          value={value}
          size={size}
          level="H"
          bgColor="#ffffff"
          fgColor="#0b1324"
          imageSettings={{
            src: TG_LOGO,
            height: Math.round(size * 0.23),
            width: Math.round(size * 0.23),
            excavate: true,
          }}
        />
      </div>
    </div>
  );
}
