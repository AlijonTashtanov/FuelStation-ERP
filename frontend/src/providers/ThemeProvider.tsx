import { useEffect } from 'react';
import { Theme } from '@radix-ui/themes';
import { useUIStore } from '@/store/ui';

export function ThemeProvider({ children }: { children: React.ReactNode }) {
  const theme = useUIStore((s) => s.theme);
  const chromeColor = useUIStore((s) => s.chromeColor);
  useEffect(() => {
    const root = document.documentElement;
    root.classList.remove('light', 'dark');
    root.classList.add(theme);
    root.style.colorScheme = theme;
  }, [theme]);
  useEffect(() => {
    document.documentElement.dataset.chrome = chromeColor;
  }, [chromeColor]);
  // appearance must be bound to the store — otherwise Radix stays light and the
  // page background never switches when the theme toggles.
  // panelBackground="solid" disables Radix's default translucent panels, which
  // apply backdrop-filter: blur(64px) — that heavy blur layer is composited on
  // every dialog/popover open and stutters on the kiosk monoblock.
  return (
    <Theme appearance={theme} accentColor="indigo" grayColor="slate" radius="medium" scaling="100%" panelBackground="solid">
      {children}
    </Theme>
  );
}
