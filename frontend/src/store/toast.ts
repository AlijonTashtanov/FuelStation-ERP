import i18n from '@/i18n';
import { create } from 'zustand';

export type ToastKind = 'success' | 'error' | 'info' | 'warning';

export interface ToastMessage {
  id: string;
  kind: ToastKind;
  title: string;
  description?: string;
  durationMs?: number;
}

interface ToastState {
  toasts: ToastMessage[];
  push: (t: Omit<ToastMessage, 'id'>) => string;
  dismiss: (id: string) => void;
  /** Pointer over the toast: stop its clock (the time bar pauses with it). */
  pause: (id: string) => void;
  resume: (id: string) => void;
  clear: () => void;
}

/** How long a toast stays when the caller does not say (owner 2026-11-05). */
const DEFAULT_MS: Record<ToastKind, number> = { success: 4000, info: 4000, warning: 6000, error: 8000 };

/** Pending auto-dismiss timers, keyed by toast id. Radix's own timer pauses on
 *  window blur / pointer-near-viewport (so on an unfocused kiosk window toasts
 *  hang forever). This guarantees removal after durationMs regardless — except
 *  while the pointer is over the toast itself (pause/resume keep the time left). */
const timers = new Map<string, { handle: ReturnType<typeof setTimeout> | null; endsAt: number; left: number }>();

export const useToastStore = create<ToastState>((set, get) => ({
  toasts: [],
  push: (t) => {
    const id = `t_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
    const durationMs = t.durationMs ?? DEFAULT_MS[t.kind];
    set({ toasts: [...get().toasts, { id, ...t, durationMs }] });
    timers.set(id, { handle: setTimeout(() => get().dismiss(id), durationMs), endsAt: Date.now() + durationMs, left: durationMs });
    return id;
  },
  dismiss: (id) => {
    const timer = timers.get(id);
    if (timer) {
      if (timer.handle) clearTimeout(timer.handle);
      timers.delete(id);
    }
    set({ toasts: get().toasts.filter((t) => t.id !== id) });
  },
  pause: (id) => {
    const timer = timers.get(id);
    if (!timer?.handle) return;
    clearTimeout(timer.handle);
    timer.handle = null;
    timer.left = Math.max(0, timer.endsAt - Date.now());
  },
  resume: (id) => {
    const timer = timers.get(id);
    if (!timer || timer.handle) return;
    timer.endsAt = Date.now() + timer.left;
    timer.handle = setTimeout(() => get().dismiss(id), timer.left);
  },
  clear: () => {
    timers.forEach((t) => t.handle && clearTimeout(t.handle));
    timers.clear();
    set({ toasts: [] });
  },
}));

/** Imperative API — usable outside of React components */
export const toast = {
  success: (title: string, description?: string) =>
    useToastStore.getState().push({ kind: 'success', title, description }),
  error: (title: string, description?: string) =>
    useToastStore.getState().push({ kind: 'error', title, description }),
  info: (title: string, description?: string) =>
    useToastStore.getState().push({ kind: 'info', title, description }),
  warning: (title: string, description?: string) =>
    useToastStore.getState().push({ kind: 'warning', title, description }),
};

/** Pretty-print API errors */
export function toastApiError(err: any, fallback?: string) {
  const data = err?.response?.data;
  let msg: string = fallback ?? i18n.t('common.error');
  if (typeof data?.message === 'string') msg = data.message;
  else if (Array.isArray(data?.message)) msg = data.message.join('\n');
  else if (typeof data?.message?.message === 'string') msg = data.message.message;
  else if (typeof err?.message === 'string') msg = err.message;

  toast.error(translateErrorCode(msg));
}

/**
 * Tries several i18n lookup strategies for backend reason codes:
 *  - exact key match (legacy: e.g. "common.something")
 *  - `errors.<code>` (e.g. "no_url" → errors.no_url)
 *  - `status_<N>` pattern → specific key, else generic `errors.status_unknown`
 * Falls back to the raw message when nothing matches.
 */
export function translateErrorCode(msg: string): string {
  if (i18n.exists(msg)) return i18n.t(msg);

  // Coded message with an argument, e.g. "price_locked_filling:8" →
  // errors.price_locked_filling with {{ids}} = "8". Only matches a bare
  // snake_case code before the colon, so it won't touch real sentences.
  const argMatch = msg.match(/^([a-z_]+):(.+)$/);
  if (argMatch) {
    const key = `errors.${argMatch[1]}`;
    if (i18n.exists(key)) {
      let arg = argMatch[2];
      // ISO timestamp args (e.g. account_locked:2026-06-13T09:00:00.000Z)
      // read better as local time
      if (/^\d{4}-\d{2}-\d{2}T/.test(arg)) {
        const d = new Date(arg);
        if (!Number.isNaN(d.getTime())) arg = d.toLocaleString();
      }
      return i18n.t(key, { ids: arg });
    }
  }

  const nsKey = `errors.${msg}`;
  if (i18n.exists(nsKey)) return i18n.t(nsKey);

  const statusMatch = msg.match(/^status_(\d+)$/);
  if (statusMatch) {
    return i18n.t('errors.status_unknown', { status: statusMatch[1] });
  }

  return msg;
}
