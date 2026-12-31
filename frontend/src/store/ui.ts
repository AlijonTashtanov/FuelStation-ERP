import { create } from 'zustand';
import { persist } from 'zustand/middleware';

export type Lang = 'uz' | 'ru';
export type ThemeMode = 'light' | 'dark';
export type ChromeColor =
  | 'default'
  | 'slate'
  | 'graphite'
  | 'indigo'
  | 'violet'
  | 'emerald'
  | 'cyan'
  | 'rose'
  | 'amber';

// Premium sidebar palette — deep, sophisticated tones. The swatch is the
// actual sidebar background so the picker previews the real chrome.
export const CHROME_COLORS: { id: ChromeColor; swatch: string }[] = [
  { id: 'default', swatch: 'linear-gradient(180deg,#b23a0a,#7a2408 52%,#3a0f05)' },
  { id: 'slate', swatch: '#1e293b' },
  { id: 'graphite', swatch: '#18181b' },
  { id: 'indigo', swatch: '#1e1b4b' },
  { id: 'violet', swatch: '#2e1065' },
  { id: 'emerald', swatch: '#064e3b' },
  { id: 'cyan', swatch: '#083344' },
  { id: 'rose', swatch: '#4c0519' },
  { id: 'amber', swatch: '#451a03' },
];

interface UIState {
  language: Lang;
  theme: ThemeMode;
  chromeColor: ChromeColor;
  sidebarCollapsed: boolean;
  setLanguage: (l: Lang) => void;
  setTheme: (t: ThemeMode) => void;
  toggleTheme: () => void;
  setChromeColor: (c: ChromeColor) => void;
  toggleSidebar: () => void;
}

export const useUIStore = create<UIState>()(
  persist(
    (set, get) => ({
      language: 'uz',
      theme: 'light',
      chromeColor: 'default',
      sidebarCollapsed: false,
      setLanguage: (language) => set({ language }),
      setTheme: (theme) => set({ theme }),
      toggleTheme: () => set({ theme: get().theme === 'light' ? 'dark' : 'light' }),
      setChromeColor: (chromeColor) => set({ chromeColor }),
      toggleSidebar: () => set({ sidebarCollapsed: !get().sidebarCollapsed }),
    }),
    { name: 'azs-ui' },
  ),
);
