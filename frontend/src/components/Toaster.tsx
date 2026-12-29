import * as RadixToast from '@radix-ui/react-toast';
import { useEffect } from 'react';
import type { ReactNode } from 'react';
import { useToastStore, ToastKind } from '@/store/toast';

const glyph = (children: ReactNode) => (
  <svg
    width="17"
    height="17"
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    strokeWidth="2.4"
    strokeLinecap="round"
    strokeLinejoin="round"
    aria-hidden
  >
    {children}
  </svg>
);

const ICONS: Record<ToastKind, ReactNode> = {
  success: glyph(<polyline points="20 6 9 17 4 12" />),
  error: glyph(
    <>
      <line x1="18" y1="6" x2="6" y2="18" />
      <line x1="6" y1="6" x2="18" y2="18" />
    </>,
  ),
  info: glyph(
    <>
      <circle cx="12" cy="12" r="9" />
      <path d="M12 11v5M12 7.5v.01" />
    </>,
  ),
  warning: glyph(
    <>
      <path d="M12 3.8 21.5 19.5H2.5L12 3.8Z" />
      <path d="M12 10v4M12 16.5v.01" />
    </>,
  ),
};

/** At most this many on screen; older ones keep counting down out of sight. */
const MAX_VISIBLE = 3;

export default function Toaster() {
  const toasts = useToastStore((s) => s.toasts);
  const dismiss = useToastStore((s) => s.dismiss);
  const pause = useToastStore((s) => s.pause);
  const resume = useToastStore((s) => s.resume);

  // A toast pushed out of sight unmounts without a pointer-leave — its clock runs again.
  useEffect(() => {
    for (const t of toasts.slice(0, -MAX_VISIBLE)) resume(t.id);
  }, [toasts, resume]);

  return (
    <RadixToast.Provider swipeDirection="down" duration={5000}>
      {toasts.slice(-MAX_VISIBLE).map((t) => (
        <RadixToast.Root
          key={t.id}
          duration={t.durationMs ?? 5000}
          onOpenChange={(open) => !open && dismiss(t.id)}
          onPointerEnter={() => pause(t.id)}
          onPointerLeave={() => resume(t.id)}
          className={`azs-toast azs-toast--${t.kind}`}
          style={{ ['--azs-toast-ms' as string]: `${t.durationMs ?? 5000}ms` }}
        >
          <div className="azs-toast-icon">{ICONS[t.kind]}</div>
          <div className="azs-toast-body">
            <RadixToast.Title className="azs-toast-title">{t.title}</RadixToast.Title>
            {t.description && (
              <RadixToast.Description className="azs-toast-desc">
                {t.description}
              </RadixToast.Description>
            )}
          </div>
          <RadixToast.Close className="azs-toast-close" aria-label="Close">
            ×
          </RadixToast.Close>
          <div className="azs-toast-time" aria-hidden />
        </RadixToast.Root>
      ))}
      <RadixToast.Viewport className="azs-toast-viewport" />
    </RadixToast.Provider>
  );
}
