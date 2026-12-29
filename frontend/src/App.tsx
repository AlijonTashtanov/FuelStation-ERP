import { useEffect } from 'react';
import { Navigate, Route, Routes } from 'react-router-dom';
import { Flex, Spinner } from '@radix-ui/themes';
import { useQuery } from '@tanstack/react-query';
import { useAuthStore } from '@/store/auth';
import { api } from '@/api/client';
import { LicenseBlock } from '@/components/LicenseBlock';
import LoginPage from '@/pages/LoginPage';
import AppShell from '@/layout/AppShell';
import Dashboard from '@/pages/Dashboard';
import Sales from '@/pages/Sales';
import Shifts from '@/pages/Shifts';
import Attendance from '@/pages/Attendance';
import Users from '@/pages/Users';
import Clients from '@/pages/Clients';
import ClientDetail from '@/pages/ClientDetail';
import Refuels from '@/pages/Refuels';
import Contracts from '@/pages/Contracts';
import Statistics from '@/pages/Statistics';
import { useStationPolicy } from '@/hooks/useStationPolicy';
import Columns from '@/pages/Columns';
import Expenses from '@/pages/Expenses';
import Requests from '@/pages/Requests';
import Settings from '@/pages/Settings';
import RolesPage from '@/pages/Roles';
import Tank from '@/pages/Tank';
import FuelPage from '@/pages/Fuel';
import AuditLog from '@/pages/AuditLog';

function FullScreen({ children }: { children: React.ReactNode }) {
  return (
    <Flex align="center" justify="center" style={{ height: '100vh' }}>
      {children}
    </Flex>
  );
}

interface LicenseStatus {
  ok: boolean;
  code: string;
  enforcing: boolean;
  fillialCode: string | null;
  paidUntil: string | null;
  daysRemaining: number | null;
}

/**
 * Post-login license gate. Only mounted once authenticated (inside
 * ProtectedRoute), it hard-blocks the whole panel when this EDGE station is
 * enforcing and the lease is invalid — `enforcing && !ok`. That flag pair is
 * essential: a non-edge cloud/admin build returns ok:false/enforcing:false, so
 * it never self-blocks. Polls every 60s + on window focus so the block lifts
 * automatically the moment a lease refresh succeeds (payment landed / re-bind).
 */
function LicenseGate({ children }: { children: React.ReactNode }) {
  const { data, isLoading } = useQuery<LicenseStatus>({
    queryKey: ['license', 'status'],
    queryFn: () => api.get('/license/status').then((r) => r.data),
    refetchInterval: 60_000,
    refetchOnWindowFocus: true,
  });
  // First fetch: hold on a spinner rather than flash the panel then block it.
  if (isLoading) return <FullScreen><Spinner size="3" /></FullScreen>;
  if (data?.enforcing && !data.ok) return <LicenseBlock status={data} />;
  return <>{children}</>;
}

function ProtectedRoute({ children }: { children: React.ReactNode }) {
  const { user, bootstrapped } = useAuthStore();
  if (!bootstrapped) return <FullScreen><Spinner size="3" /></FullScreen>;
  if (!user) return <Navigate to="/login" replace />;
  // Every user (incl. per-fillial super-admins) is pinned to their own branch
  // server-side — no branch-pick step.
  return <LicenseGate>{children}</LicenseGate>;
}

/**
 * Page-level permission gate. Blocks direct URL access to a route the user lacks
 * the permission for (the sidebar already hides the link; this stops manual
 * navigation), redirecting them back to the dashboard.
 */
function RequirePerm({ perm, children }: { perm: string; children: React.ReactNode }) {
  const hasPerm = useAuthStore((s) => s.hasPerm);
  if (perm && !hasPerm(perm)) return <Navigate to="/dashboard" replace />;
  return <>{children}</>;
}

/**
 * Owner-policy gate (CEO panel → station policy, every station user incl. the
 * super-admin). Holds the page on an in-flow spinner until the policy is known,
 * so it mounts with the floor already applied (no unclamped first requests, no
 * 902 flash) — and, for Statistics, redirects instead of mounting a page whose
 * every query the backend would refuse with 403. The sidebar hides the entry;
 * this stops manual navigation.
 */
function PolicyGate({ statistics, children }: { statistics?: boolean; children: React.ReactNode }) {
  const { ready, hideStatistics } = useStationPolicy();
  if (!ready) {
    return (
      <Flex align="center" justify="center" py="9">
        <Spinner size="3" />
      </Flex>
    );
  }
  if (statistics && hideStatistics) return <Navigate to="/dashboard" replace />;
  return <>{children}</>;
}

export default function App() {
  const setUser = useAuthStore((s) => s.setUser);
  const setBootstrapped = useAuthStore((s) => s.setBootstrapped);

  useEffect(() => {
    let cancelled = false;
    // Resolve the session on launch, distinguishing a GENUINE no-session (401 —
    // the axios client already tried /auth/refresh) from the backend being
    // momentarily unreachable. The latter happens right after an OTA relaunch:
    // the webview restores the app URL while the watchdog is still respawning
    // :3001, so /auth/me hits a NETWORK error. Treating that as "logged out"
    // dumped a valid session onto the login screen. Instead we keep the boot
    // spinner up and retry until the backend answers — only a real 401/403 (or
    // giving up) shows the login form.
    const boot = async () => {
      for (let attempt = 0; attempt < 10 && !cancelled; attempt++) {
        try {
          const r = await api.get('/auth/me');
          if (!cancelled) {
            setUser(r.data.user);
            setBootstrapped(true);
          }
          return;
        } catch (err: any) {
          const status = err?.response?.status;
          if (status === 401 || status === 403) {
            if (!cancelled) {
              setUser(null);
              setBootstrapped(true);
            }
            return; // genuine no-session → login
          }
          // Backend not up yet (post-OTA restart / network blip) → wait + retry,
          // leaving `bootstrapped` false so ProtectedRoute keeps the spinner.
          await new Promise((res) => setTimeout(res, 600 + attempt * 400));
        }
      }
      if (!cancelled) {
        setUser(null);
        setBootstrapped(true); // gave up after ~25s → fall back to login
      }
    };
    void boot();
    return () => {
      cancelled = true;
    };
  }, [setUser, setBootstrapped]);

  return (
    <Routes>
      <Route path="/login" element={<LoginPage />} />
      <Route
        path="/*"
        element={
          <ProtectedRoute>
            <AppShell>
              <Routes>
                <Route index element={<Navigate to="/dashboard" replace />} />
                <Route path="dashboard" element={<Dashboard />} />
                <Route path="sales" element={<RequirePerm perm="sales.read"><PolicyGate><Sales /></PolicyGate></RequirePerm>} />
                <Route path="shifts" element={<RequirePerm perm="shifts.read"><PolicyGate><Shifts /></PolicyGate></RequirePerm>} />
                <Route path="attendance" element={<RequirePerm perm="attendance.read"><Attendance /></RequirePerm>} />
                <Route path="users" element={<RequirePerm perm="users.read"><Users /></RequirePerm>} />
                <Route path="clients" element={<RequirePerm perm="clients.read"><Clients /></RequirePerm>} />
                <Route path="clients/:id" element={<RequirePerm perm="clients.read"><ClientDetail /></RequirePerm>} />
                <Route path="refuels" element={<RequirePerm perm="refuels.read"><Refuels /></RequirePerm>} />
                <Route path="contracts" element={<RequirePerm perm="contracts.read"><Contracts /></RequirePerm>} />
                <Route
                  path="statistics"
                  element={
                    <RequirePerm perm="statistics.read">
                      <PolicyGate statistics><Statistics /></PolicyGate>
                    </RequirePerm>
                  }
                />
                <Route path="columns" element={<RequirePerm perm="columns.write"><Columns /></RequirePerm>} />
                <Route path="expenses" element={<RequirePerm perm="expenses.read"><Expenses /></RequirePerm>} />
                <Route path="requests" element={<RequirePerm perm="requests.read"><Requests /></RequirePerm>} />
                <Route path="settings" element={<RequirePerm perm="settings.write"><Settings /></RequirePerm>} />
                <Route path="roles" element={<RequirePerm perm="roles.read"><RolesPage /></RequirePerm>} />
                <Route path="tank" element={<RequirePerm perm="tank.read"><Tank /></RequirePerm>} />
                <Route path="fuel" element={<RequirePerm perm="fuel.write"><FuelPage /></RequirePerm>} />
                <Route path="audit" element={<RequirePerm perm="audit.read"><AuditLog /></RequirePerm>} />
                <Route path="*" element={<Navigate to="/dashboard" replace />} />
              </Routes>
            </AppShell>
          </ProtectedRoute>
        }
      />
    </Routes>
  );
}
