import { useEffect, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { NavLink, useNavigate } from 'react-router-dom';
import { useAuthStore } from '@/store/auth';
import { useUIStore } from '@/store/ui';
import { api } from '@/api/client';
import { toast } from '@/store/toast';
import { LogoMark, LogoWordmark } from '@/components/Logo';
import { TopbarClock } from '@/components/TopbarClock';
import { LicenseExpiryAlert } from '@/components/LicenseExpiryAlert';
import { NAV_ICONS } from './navIcons';
import { useStationPolicy } from '@/hooks/useStationPolicy';
import {
  Avatar, Button, DropdownMenu, Flex, Select, Text,
} from '@radix-ui/themes';

const SunGlyph = ({ size = 11 }: { size?: number }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
    <circle cx="12" cy="12" r="4.5" />
    <path d="M12 2.5v2M12 19.5v2M4.6 4.6l1.4 1.4M18 18l1.4 1.4M2.5 12h2M19.5 12h2M4.6 19.4l1.4-1.4M18 6l1.4-1.4" />
  </svg>
);
const MoonGlyph = ({ size = 11 }: { size?: number }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="currentColor" aria-hidden>
    <path d="M20 14.6A8.2 8.2 0 1 1 9.4 4 6.6 6.6 0 0 0 20 14.6Z" />
  </svg>
);

interface NavItem { to: string; labelKey: string; perm: string; group?: string }

const NAV: NavItem[] = [
  // Dashboard is the home screen for every authenticated user — no permission gate.
  { to: '/dashboard', labelKey: 'menu.dashboard', perm: '' },
  { to: '/sales', labelKey: 'menu.sales', perm: 'sales.read' },
  { to: '/shifts', labelKey: 'menu.shifts', perm: 'shifts.read' },
  { to: '/attendance', labelKey: 'menu.attendance', perm: 'attendance.read' },
  { to: '/clients', labelKey: 'menu.clients', perm: 'clients.read' },
  { to: '/refuels', labelKey: 'menu.refuels', perm: 'refuels.read' },
  // Contracts is hidden from the menu (2026-08-04 request) — the /contracts
  // route itself stays reachable by URL for anyone with contracts.read.
  // { to: '/contracts', labelKey: 'menu.contracts', perm: 'contracts.read' },
  { to: '/expenses', labelKey: 'menu.expenses', perm: 'expenses.read' },
  { to: '/requests', labelKey: 'menu.requests', perm: 'requests.read' },
  { to: '/tank', labelKey: 'menu.tank', perm: 'tank.read' },
  { to: '/statistics', labelKey: 'menu.statistics', perm: 'statistics.read' },
  { to: '/fuel', labelKey: 'menu.fuel', perm: 'fuel.write', group: 'admin' },
  { to: '/columns', labelKey: 'menu.columns', perm: 'columns.write', group: 'admin' },
  { to: '/users', labelKey: 'menu.users', perm: 'users.read', group: 'admin' },
  { to: '/roles', labelKey: 'menu.roles', perm: 'roles.read', group: 'admin' },
  { to: '/settings', labelKey: 'menu.settings', perm: 'settings.write', group: 'admin' },
  { to: '/audit', labelKey: 'menu.auditLog', perm: 'audit.read', group: 'admin' },
];

function NavRow({
  to, labelKey, collapsed, badge,
}: { to: string; labelKey: string; collapsed: boolean; badge?: number }) {
  const { t } = useTranslation();
  const def = NAV_ICONS[to];
  const showBadge = !!badge && badge > 0;
  return (
    <NavLink
      to={to}
      className={({ isActive }) => 'azs-nav-link' + (isActive ? ' active' : '')}
      title={collapsed ? t(labelKey) : undefined}
    >
      <span className="azs-nav-icon" style={{ position: 'relative' }}>
        {def && <def.Icon style={{ color: def.color }} />}
        {/* Collapsed rail: only a dot fits next to the icon. */}
        {collapsed && showBadge && (
          <span style={{
            position: 'absolute', top: -3, right: -4, width: 8, height: 8,
            borderRadius: '50%', background: '#ef4444', boxShadow: '0 0 0 2px var(--color-panel-solid, #fff)',
          }} />
        )}
      </span>
      <span className="azs-nav-label">{t(labelKey)}</span>
      {!collapsed && showBadge && (
        <span style={{
          marginLeft: 'auto', minWidth: 18, height: 18, padding: '0 5px',
          borderRadius: 9, background: '#ef4444', color: '#fff', fontSize: 11, fontWeight: 700,
          display: 'inline-flex', alignItems: 'center', justifyContent: 'center', lineHeight: 1,
        }}>
          {badge! > 99 ? '99+' : badge}
        </span>
      )}
    </NavLink>
  );
}

export default function AppShell({ children }: { children: React.ReactNode }) {
  const { t } = useTranslation();
  const nav = useNavigate();
  const { user, hasPerm, setUser } = useAuthStore();
  // Owner (CEO panel) station policy: may hide the Statistics entry for every
  // station user (the route + API are gated too — see App.tsx / the backend).
  // Until the policy is known the entry stays out, so it never flashes in and
  // then vanishes.
  const { ready, hideStatistics } = useStationPolicy();
  const { language, theme, sidebarCollapsed, setLanguage, toggleTheme, toggleSidebar } =
    useUIStore();
  // Support contact URL is admin-configurable (central Telegram support bot);
  // start with the built-in default so the link works before the fetch resolves.
  const [supportUrl, setSupportUrl] = useState('https://t.me/silkwaylabs_admin');

  useEffect(() => {
    api
      .get<{ url: string }>('/telegram/support-contact')
      .then((r) => { if (r.data?.url) setSupportUrl(r.data.url); })
      .catch(() => {/* keep default */});
  }, []);

  const logout = async () => {
    try {
      await api.post('/auth/logout');
      toast.info(t('auth.logout'), user?.fullName);
    } catch {/* ignore */}
    setUser(null);
    nav('/login');
  };

  const main = NAV.filter(
    (n) =>
      !n.group &&
      (!n.perm || hasPerm(n.perm)) &&
      !(n.to === '/statistics' && (!ready || hideStatistics)),
  );
  const admin = NAV.filter((n) => n.group === 'admin' && (!n.perm || hasPerm(n.perm)));

  // Pending («new», unreviewed) request count → a red badge on the Arizalar nav
  // row. Polled + refetched on focus so it stays fresh without a socket wire.
  const { data: reqPending } = useQuery<{ count: number }>({
    queryKey: ['requests-pending-count'],
    queryFn: () => api.get('/requests/pending-count').then((r) => r.data),
    enabled: hasPerm('requests.read'),
    refetchInterval: 30000,
    refetchOnWindowFocus: true,
  });
  const pendingReq = reqPending?.count ?? 0;

  return (
    <div className="azs-shell" data-sidebar={sidebarCollapsed ? 'collapsed' : 'expanded'}>
      {/* License-expiry reminder (≤7 days, once/day). Inert off-edge. */}
      <LicenseExpiryAlert />
      <aside className="azs-sidebar">
        {/* Sidebar header: the AZS ERP brand mark (links home) + collapse
            toggle, side-by-side. Expanded shows the full wordmark; the 64px
            rail shows just the badge so the brand stays present while compact. */}
        <Flex align="center" justify="between" gap="2" mb="4" px="2" className="azs-header">
          <NavLink to="/dashboard" className="azs-brand-link" title={t('app.name')}>
            {sidebarCollapsed ? <LogoMark size={32} /> : <LogoWordmark size={32} />}
          </NavLink>
          <button
            type="button"
            className="azs-sidebar-toggle"
            onClick={toggleSidebar}
            title={sidebarCollapsed ? t('common.expand') : t('common.collapse')}
            aria-label="Toggle sidebar"
          >
            <svg
              width="16"
              height="16"
              viewBox="0 0 16 16"
              fill="none"
              stroke="currentColor"
              strokeWidth="2"
              strokeLinecap="round"
              strokeLinejoin="round"
              aria-hidden
            >
              <polyline points={sidebarCollapsed ? '6 4 11 8 6 12' : '10 4 5 8 10 12'} />
            </svg>
          </button>
        </Flex>

        {main.map((n) => (
          <NavRow
            key={n.to}
            to={n.to}
            labelKey={n.labelKey}
            collapsed={sidebarCollapsed}
            badge={n.to === '/requests' ? pendingReq : undefined}
          />
        ))}

        {admin.length > 0 && (
          <>
            <Text size="1" className="azs-admin-label" mt="4" mb="2" mx="3" as="div" style={{ textTransform: 'uppercase', letterSpacing: 0.5 }}>
              {t('menu.adminGroup')}
            </Text>
            {admin.map((n) => (
              <NavRow key={n.to} to={n.to} labelKey={n.labelKey} collapsed={sidebarCollapsed} />
            ))}
          </>
        )}

        {/* Support — opens the admin-configured Telegram support bot in a new tab
            (falls back to the built-in default). External link (not a route),
            styled like the nav rows, pinned below the menu. */}
        <a
          href={supportUrl}
          target="_blank"
          rel="noopener noreferrer"
          className="azs-nav-link"
          title={sidebarCollapsed ? t('menu.support') : undefined}
          style={{ marginTop: 16 }}
        >
          <span className="azs-nav-icon">
            <svg width="20" height="20" viewBox="0 0 24 24" fill="#229ED9" aria-hidden>
              <path d="M9.78 18.65l.28-4.23 7.68-6.92c.34-.31-.07-.46-.52-.19L7.74 13.3 3.64 12c-.88-.25-.89-.86.2-1.3l15.97-6.16c.73-.33 1.43.18 1.15 1.3l-2.72 12.81c-.19.91-.74 1.13-1.5.71L12.6 16.3l-1.99 1.93c-.23.23-.42.42-.83.42z" />
            </svg>
          </span>
          <span className="azs-nav-label">{t('menu.support')}</span>
        </a>
      </aside>

      <main className="azs-content">
        <header className="azs-topbar">
          <Flex align="center" gap="2">
            <span className="azs-topbar__fillial">{user?.fillialName || t('app.name')}</span>
          </Flex>
          <TopbarClock />
          <Flex gap="3" align="center">
            <Select.Root value={language} onValueChange={(v) => setLanguage(v as any)}>
              <Select.Trigger />
              <Select.Content>
                <Select.Item value="uz">
                  <span className="lang-item">
                    <svg className="lang-flag" width="18" height="12" viewBox="0 0 18 12" aria-hidden>
                      <rect width="18" height="4" fill="#0099b5"/>
                      <rect y="4" width="18" height="4" fill="#ffffff"/>
                      <rect y="8" width="18" height="4" fill="#1eb53a"/>
                      <rect y="3.7" width="18" height="0.6" fill="#ce1126"/>
                      <rect y="7.7" width="18" height="0.6" fill="#ce1126"/>
                    </svg>
                    UZ
                  </span>
                </Select.Item>
                <Select.Item value="ru">
                  <span className="lang-item">
                    <svg className="lang-flag" width="18" height="12" viewBox="0 0 18 12" aria-hidden>
                      <rect width="18" height="4" fill="#ffffff"/>
                      <rect y="4" width="18" height="4" fill="#0039a6"/>
                      <rect y="8" width="18" height="4" fill="#d52b1e"/>
                    </svg>
                    RU
                  </span>
                </Select.Item>
              </Select.Content>
            </Select.Root>
            <button
              type="button"
              className="theme-toggle"
              onClick={toggleTheme}
              title={theme === 'light' ? t('common.dark') : t('common.light')}
              role="switch"
              aria-checked={theme === 'dark'}
              aria-label="Toggle theme"
            >
              <span className="theme-toggle__sun" aria-hidden><SunGlyph /></span>
              <span className="theme-toggle__moon" aria-hidden><MoonGlyph /></span>
              <span className="theme-toggle__knob" aria-hidden style={{ color: theme === 'dark' ? '#7dd3fc' : '#f59e0b' }}>
                {theme === 'dark' ? <MoonGlyph size={12} /> : <SunGlyph size={12} />}
              </span>
            </button>
            <DropdownMenu.Root>
              <DropdownMenu.Trigger>
                <Button variant="soft">
                  <Avatar size="1" fallback={user?.fullName?.[0] ?? '?'} />
                  {user?.fullName}
                </Button>
              </DropdownMenu.Trigger>
              <DropdownMenu.Content>
                <DropdownMenu.Item onSelect={() => nav('/users')}>
                  {t('menu.users')}
                </DropdownMenu.Item>
                <DropdownMenu.Separator />
                <DropdownMenu.Item color="red" onSelect={logout}>
                  {t('auth.logout')}
                </DropdownMenu.Item>
              </DropdownMenu.Content>
            </DropdownMenu.Root>
          </Flex>
        </header>
        <div className="azs-page">{children}</div>
      </main>
    </div>
  );
}
