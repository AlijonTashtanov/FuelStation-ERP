import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Navigate, useNavigate } from 'react-router-dom';
import { api } from '@/api/client';
import { useAuthStore } from '@/store/auth';
import { useUIStore } from '@/store/ui';
import { toast, toastApiError, translateErrorCode } from '@/store/toast';
import { LogoWordmark } from '@/components/Logo';
import styles from './LoginPage.module.css';

// Reserved labels that are NOT a tenant subdomain (mirror of the backend
// tenant-resolver). On localhost / IP / single-label hosts there is no tenant.
const RESERVED_LABELS = new Set(['localhost', 'www', 'api', 'ceo', 'admin', 'central', 'azs']);

/** The tenant slug derived from the host's first DNS label, or null when the
 *  host carries no real tenant subdomain (e.g. plain localhost). Lets the login
 *  show WHICH tenant you are signing into in multi-tenant deployments. */
function currentTenantSlug(): string | null {
  const host = window.location.hostname; // e.g. "alijon.localhost" or "alijon.azs-erp.uz"
  const parts = host.split('.');
  if (parts.length < 2) return null; // bare host, no subdomain
  const label = parts[0].toLowerCase().trim();
  if (!label || RESERVED_LABELS.has(label)) return null;
  if (/^\d+$/.test(label)) return null; // IP literal
  if (!/^[a-z0-9]+$/.test(label)) return null;
  return label;
}

export default function LoginPage() {
  const { t } = useTranslation();
  const nav = useNavigate();
  const { user, setUser } = useAuthStore();
  const { language, setLanguage } = useUIStore();
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [showPwd, setShowPwd] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Telegram-2FA second step: login returned `otpRequired`, the `azs_otp` cookie
  // is set server-side, and we now collect the 6-digit code.
  const [otpStep, setOtpStep] = useState(false);
  const [otpCode, setOtpCode] = useState('');
  // Seed instantly from the host (works on a real subdomain); the backend then
  // confirms it — and fills it in when the host is plain localhost (dev Host-pin),
  // since the server resolves the tenant from the request Host either way.
  const [tenant, setTenant] = useState<string | null>(currentTenantSlug());
  // On an edge monoblock the backend also returns WHICH branch this terminal is,
  // so the operator sees e.g. "MSI-FERGANA" (there is no tenant subdomain locally).
  const [fillial, setFillial] = useState<{ name: string; code: string | null } | null>(null);

  useEffect(() => {
    let cancelled = false;
    // Retry transient failures: right after an OTA the watchdog restarts the
    // backend, so the webview can load the login page while :3001 is briefly
    // down — a single attempt would leave the station name blank until a manual
    // refresh. Retry a few times (backing off) so the branch name fills in on
    // its own once the backend is up. A 404 unknown_tenant is NOT transient
    // (multi-tenant redirect) — handle it immediately, no retry.
    const load = async () => {
      for (let attempt = 0; attempt < 6 && !cancelled; attempt++) {
        try {
          const r = await api.get('/auth/tenant');
          if (cancelled) return;
          setTenant(r.data?.slug ?? null);
          setFillial(r.data?.fillial ?? null);
          return;
        } catch (err: any) {
          if (err?.response?.status === 404 && err.response?.data?.message === 'unknown_tenant') {
            const parts = window.location.hostname.split('.');
            if (parts.length > 2) {
              window.location.replace(`${window.location.protocol}//${parts.slice(1).join('.')}`);
            }
            return; // definitive — don't retry
          }
          // Transient (backend restarting / network blip) → wait and retry.
          await new Promise((res) => setTimeout(res, 800 + attempt * 400));
        }
      }
    };
    void load();
    return () => {
      cancelled = true;
    };
  }, []);

  if (user) return <Navigate to="/dashboard" replace />;

  const submitPassword = async () => {
    setBusy(true);
    setError(null);
    try {
      const r = await api.post('/auth/login', { username, password });
      // Telegram 2FA: no session yet — switch to the code step.
      if (r.data?.otpRequired) {
        setOtpStep(true);
        setOtpCode('');
        return;
      }
      setUser(r.data.user);
      toast.success(t('common.success'), `${r.data.user.fullName}`);
      nav('/dashboard');
    } catch (err: any) {
      const raw = err.response?.data?.message;
      setError(typeof raw === 'string' ? translateErrorCode(raw) : t('auth.wrongCredentials'));
      toastApiError(err, t('auth.wrongCredentials'));
    } finally {
      setBusy(false);
    }
  };

  // verify-otp always answers 200 with the outcome in the body (so the re-signed
  // pending cookie is reliably sent and the axios 401-refresh never fires).
  // `codeArg` lets the OTP cells auto-submit the moment all 6 digits are entered.
  const submitOtp = async (codeArg?: string) => {
    const c = codeArg ?? otpCode;
    if (busy || c.length !== 6) return;
    setBusy(true);
    setError(null);
    try {
      const r = await api.post('/auth/verify-otp', { code: c });
      if (r.data?.user) {
        setUser(r.data.user);
        toast.success(t('common.success'), `${r.data.user.fullName}`);
        nav('/dashboard');
        return;
      }
      const code = r.data?.error;
      if (code === 'invalid_otp') {
        setError(t('auth.otpInvalid', { remaining: r.data.remaining ?? 0 }));
        setOtpCode('');
      } else {
        // burned / expired / missing — send the user back to the password step.
        setError(t(code === 'too_many_otp' ? 'auth.otpTooMany' : 'auth.otpExpired'));
        setOtpStep(false);
        setOtpCode('');
        setPassword('');
      }
    } catch (err: any) {
      toastApiError(err, t('auth.otpExpired'));
    } finally {
      setBusy(false);
    }
  };

  const onFormSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (otpStep) void submitOtp();
    else void submitPassword();
  };

  return (
    <div className={styles.screen}>
      <div className={styles.grid} aria-hidden />

      {(fillial || tenant) && (
        <div
          className={styles.tenant}
          title={fillial ? `Filial: ${fillial.name}${fillial.code ? ` (${fillial.code})` : ''}` : `AZS: ${tenant}`}
        >
          <span className={styles.tenantIcon}>
            <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
              <path d="M3 21h18" />
              <path d="M5 21V7l8-4v18" />
              <path d="M19 21V11l-6-4" />
              <path d="M9 9v.01M9 12v.01M9 15v.01M9 18v.01" />
            </svg>
          </span>
          <span className={styles.tenantBody}>
            <span className={styles.tenantName}>{fillial ? fillial.name : tenant}</span>
            <span className={styles.tenantSub}>{fillial?.code || 'Benzin ERP'}</span>
          </span>
        </div>
      )}

      <form className={styles.card} onSubmit={onFormSubmit}>
        <div className={styles.brandRow}>
          <LogoWordmark size={34} tagline={false} subtitle="Client Terminal" />

          <select
            className={styles.lang}
            value={language}
            onChange={(e) => setLanguage(e.target.value as any)}
            aria-label="Language"
          >
            <option value="uz">UZ</option>
            <option value="ru">RU</option>
          </select>
        </div>

        {!otpStep && (
          <>
            <div className={styles.field}>
              <label className={styles.label} htmlFor="username">{t('auth.username')}</label>
              <input
                id="username"
                className={styles.input}
                value={username}
                onChange={(e) => setUsername(e.target.value)}
                required
                autoFocus
                autoComplete="username"
              />
            </div>

            <div className={styles.field}>
              <label className={styles.label} htmlFor="password">{t('auth.password')}</label>
              <div className={styles.pwWrap}>
                <input
                  id="password"
                  className={styles.input}
                  type={showPwd ? 'text' : 'password'}
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  required
                  autoComplete="current-password"
                />
                <button
                  type="button"
                  className={styles.toggle}
                  onClick={() => setShowPwd((v) => !v)}
                  tabIndex={-1}
                >
                  {showPwd ? (
                    <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                      <path d="M9.9 4.24A9.12 9.12 0 0 1 12 4c7 0 10 8 10 8a18.5 18.5 0 0 1-2.16 3.19M6.61 6.61A18.5 18.5 0 0 0 2 12s3 8 10 8a9.12 9.12 0 0 0 5.39-1.61" />
                      <path d="M9.88 9.88a3 3 0 1 0 4.24 4.24M2 2l20 20" />
                    </svg>
                  ) : (
                    <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                      <path d="M2 12s3-8 10-8 10 8 10 8-3 8-10 8-10-8-10-8Z" />
                      <circle cx="12" cy="12" r="3" />
                    </svg>
                  )}
                </button>
              </div>
            </div>
          </>
        )}

        {otpStep && (
          <div className={styles.field}>
            <label className={styles.label}>{t('auth.otpTitle')}</label>
            <OtpCells
              value={otpCode}
              onChange={setOtpCode}
              onComplete={(v) => void submitOtp(v)}
              disabled={busy}
            />
            <div style={{ fontSize: 12, color: '#8a91a0', marginTop: 10, textAlign: 'center' }}>
              {t('auth.otpHint')}
            </div>
          </div>
        )}

        {error && <div className={styles.err}>{error}</div>}

        <button type="submit" className={styles.submit} disabled={busy || (otpStep && otpCode.length !== 6)}>
          {busy ? <span className={styles.spinner} /> : otpStep ? t('auth.otpVerify') : t('auth.login')}
        </button>

        {otpStep && (
          <button
            type="button"
            onClick={() => { setOtpStep(false); setOtpCode(''); setError(null); setPassword(''); }}
            style={{ marginTop: 10, background: 'none', border: 'none', color: 'var(--accent-11)', cursor: 'pointer', fontSize: 13 }}
          >
            ← {t('auth.otpBack')}
          </button>
        )}
      </form>
    </div>
  );
}

/**
 * OTP entry — one cell per digit, centered. Type to advance, Backspace to clear +
 * step back, ←/→ to move, and paste (anywhere) fills the whole code. The value is
 * the compact digit string the form submits; cells are derived from it. Ported
 * from the CEO panel so both apps share the same 2FA entry feel.
 */
function OtpCells({
  value,
  onChange,
  onComplete,
  disabled,
  length = 6,
}: {
  value: string;
  onChange: (v: string) => void;
  onComplete?: (v: string) => void;
  disabled?: boolean;
  length?: number;
}) {
  const refs = useRef<Array<HTMLInputElement | null>>([]);
  const digits = Array.from({ length }, (_, i) => value[i] ?? '');

  const focusAt = (i: number) => {
    const el = refs.current[Math.max(0, Math.min(length - 1, i))];
    el?.focus();
    el?.select();
  };

  const set = (raw: string) => {
    const clean = raw.replace(/\D/g, '').slice(0, length);
    onChange(clean);
    return clean;
  };

  const handleChange = (i: number, raw: string) => {
    const typed = raw.replace(/\D/g, '');
    if (!typed) return; // ignore non-digit keystrokes
    const merged = set(value.slice(0, i) + typed + value.slice(i + 1));
    focusAt(Math.min(i + typed.length, length - 1));
    if (merged.length === length) onComplete?.(merged);
  };

  const handleKeyDown = (i: number, e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'Backspace') {
      e.preventDefault();
      if (value[i]) set(value.slice(0, i) + value.slice(i + 1));
      else if (i > 0) {
        set(value.slice(0, i - 1) + value.slice(i));
        focusAt(i - 1);
      }
    } else if (e.key === 'ArrowLeft') {
      e.preventDefault();
      focusAt(i - 1);
    } else if (e.key === 'ArrowRight') {
      e.preventDefault();
      focusAt(i + 1);
    }
  };

  const handlePaste = (e: React.ClipboardEvent<HTMLInputElement>) => {
    e.preventDefault();
    const pasted = e.clipboardData.getData('text').replace(/\D/g, '').slice(0, length);
    if (!pasted) return;
    const merged = set(pasted);
    focusAt(Math.min(merged.length, length - 1));
    if (merged.length === length) onComplete?.(merged);
  };

  return (
    <div className={styles.otpRow} onPaste={handlePaste}>
      {digits.map((d, i) => (
        <input
          key={i}
          ref={(el) => {
            refs.current[i] = el;
          }}
          className={`${styles.otpCell} ${d ? styles.otpCellFilled : ''}`}
          type="text"
          inputMode="numeric"
          autoComplete={i === 0 ? 'one-time-code' : 'off'}
          maxLength={1}
          value={d}
          disabled={disabled}
          autoFocus={i === 0}
          aria-label={`OTP ${i + 1}`}
          onChange={(e) => handleChange(i, e.target.value)}
          onKeyDown={(e) => handleKeyDown(i, e)}
          onFocus={(e) => e.currentTarget.select()}
        />
      ))}
    </div>
  );
}
