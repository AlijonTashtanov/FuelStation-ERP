import { create } from 'zustand';

export interface AuthUser {
  id: string;
  username: string;
  fullName: string;
  roleId: string | null;
  /** Role display name (e.g. 'Operator', 'Admin'). From /auth/me. Used to gate
   *  operator-only views (e.g. Sales shows only their own open-shift sales). */
  roleName?: string | null;
  /** Role's Sales scope: true → only own current-shift sales, false → all;
   *  null/undefined → legacy default (scoped only for the 'Operator' role).
   *  Mirrors the backend SalesController.operatorScope rule. */
  salesScopeShift?: boolean | null;
  /** Active branch for this session. For a regular user this is their own
   *  `users.fillialId`; for a super-admin it's the branch they picked at login
   *  (null until they pick one). Surfaced from `/auth/me`. */
  fillialId: string | null;
  /** Display name of the active branch (resolved from fillialId in /auth/me). */
  fillialName?: string | null;
  isSuperAdmin: boolean;
  permissions: string[];
  language?: 'uz' | 'ru';
  theme?: 'light' | 'dark';
}

interface AuthState {
  user: AuthUser | null;
  bootstrapped: boolean;
  setUser: (user: AuthUser | null) => void;
  setBootstrapped: (b: boolean) => void;
  hasPerm: (code: string) => boolean;
}

export const useAuthStore = create<AuthState>((set, get) => ({
  user: null,
  bootstrapped: false,
  setUser: (user) => set({ user }),
  setBootstrapped: (bootstrapped) => set({ bootstrapped }),
  hasPerm: (code) => {
    const u = get().user;
    if (!u) return false;
    if (u.isSuperAdmin) return true;
    if (u.permissions.includes(code)) return true;
    const [resource] = code.split('.');
    return u.permissions.includes(`${resource}.*`) || u.permissions.includes('*.*');
  },
}));
