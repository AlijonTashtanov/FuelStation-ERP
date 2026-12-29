import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { TenantRegistryService } from '../../common/tenant/tenant-registry.service';
import { currentTenantDb } from '../../common/tenant/tenant-context';
import { decryptConfigSecret, hasConfigEncKey } from '../../common/crypto/config-secret.crypto';
import { signTerminalLinkCode } from './telegram-link.crypto';

/** Why the central bot isn't usable (null = fully configured). Surfaced to the
 *  admin UI + logged, so a deploy can tell these cases apart:
 *   - enc_key      : telegram_bot_token is stored but can't be decrypted →
 *                    CONFIG_ENC_KEY missing or ≠ admin/CEO. Most common in deploy.
 *   - no_token     : telegram_bot_token not set in admin app_settings.
 *   - no_username  : telegram_bot_username not set in admin app_settings. */
export type BotConfigReason = 'enc_key' | 'no_token' | 'no_username' | null;

interface BotConfig {
  token: string | null;
  username: string | null;
  reason: BotConfigReason;
}

interface LangText {
  uz: string;
  ru: string;
}

/** The `otp` slice of the admin-managed `telegram_messaging` config (azs_erp_admin
 *  `app_settings`). The terminal READS this for its login OTP — message text, code
 *  lifetime, and the per-scope master switch all live in the admin panel. */
export interface OtpSettings {
  ttlSeconds: number;
  template: LangText;
  /** Admin's master switch for TERMINAL login OTP (default off). */
  terminalEnabled: boolean;
}

export interface TelegramLinkState {
  /** Terminal 2FA usable here: multi-tenant AND enabled by the admin panel. */
  available: boolean;
  /** Central bot token + username are present in azs_erp_admin.app_settings. */
  botConfigured: boolean;
  /** Why the bot isn't configured (null when it is) — for a precise admin hint. */
  reason: BotConfigReason;
  /** This user already linked a Telegram chat (2FA active). */
  linked: boolean;
  /** Deep link the user opens / the QR encodes (null when linked or unconfigured). */
  linkUrl: string | null;
}

/** Built-in OTP message defaults — mirror azs-erp-admin `defaultMessaging().otp`
 *  so behaviour is identical until an admin customizes the template. */
const DEFAULT_OTP: OtpSettings = {
  ttlSeconds: 300,
  template: {
    uz:
      '🔐 <b>Benzin ERP — kirish kodi</b>\n\n' +
      'Tasdiqlash kodi: <b>{code}</b>\n' +
      'Kod {minutes} daqiqa amal qiladi. Hech kimga bermang.',
    ru:
      '🔐 <b>Benzin ERP — код входа</b>\n\n' +
      'Код подтверждения: <b>{code}</b>\n' +
      'Код действует {minutes} мин. Никому не сообщайте.',
  },
  terminalEnabled: false,
};

/** Substitute {key} tokens (mirror of admin `renderTemplate`). */
function renderTemplate(tpl: string, vars: Record<string, string>): string {
  return Object.entries(vars).reduce((s, [k, v]) => s.split(`{${k}}`).join(v), tpl);
}

/**
 * Terminal-side Telegram 2FA. The central bot + OTP message templates are owned by
 * azs-erp-admin (`app_settings`): the bot token is encrypted, the OTP messaging
 * (`telegram_messaging` → `otp`) is plain JSON. The terminal reads + decrypts the
 * token to DM login codes, reads the admin's OTP template/TTL/enabled flag, and
 * reads/writes the central `telegram_links` table for link state. Linking happens
 * via the central bot webhook (CEO panel). Multi-tenant only.
 */
@Injectable()
export class TelegramService {
  private readonly log = new Logger(TelegramService.name);
  private botCache: { at: number; cfg: BotConfig } | null = null;
  private otpCache: { at: number; cfg: OtpSettings } | null = null;
  private supportCache: { at: number; url: string } | null = null;
  private static readonly CACHE_TTL_MS = 30_000;

  /** Fallback support contact when the admin hasn't configured a support bot yet
   *  (or on-prem with no central DB). Matches the terminal's original hard-coded
   *  link so the sidebar "Murojaat qilish" button always resolves somewhere. */
  private static readonly DEFAULT_SUPPORT_URL = 'https://t.me/silkwaylabs_admin';

  constructor(
    private readonly registry: TenantRegistryService,
    private readonly config: ConfigService,
  ) {}

  /** Central bot exists only in multi-tenant deployments. */
  get multiTenant(): boolean {
    return String(this.config.get('MULTI_TENANT') ?? '').toLowerCase() === 'true';
  }

  /** Tenant slug for the acting request context, or null (single-DB / unknown). */
  slug(): string | null {
    const db = currentTenantDb();
    return db ? db.replace(/_azs_erp$/, '') : null;
  }

  private async botConfig(): Promise<BotConfig> {
    const now = Date.now();
    if (this.botCache && now - this.botCache.at < TelegramService.CACHE_TTL_MS) return this.botCache.cfg;
    let cfg: BotConfig = { token: null, username: null, reason: 'no_token' };
    try {
      const [tokenEnc, usernameRaw] = await Promise.all([
        this.registry.getAppSetting('telegram_bot_token'),
        this.registry.getAppSetting('telegram_bot_username'),
      ]);
      const token = decryptConfigSecret(tokenEnc);
      const username = usernameRaw ? usernameRaw.replace(/^@/, '') : null;
      // Pinpoint the failure so a deploy can be fixed without guesswork.
      let reason: BotConfigReason = null;
      if (!tokenEnc) reason = 'no_token';
      else if (!token) reason = 'enc_key'; // stored but undecryptable → key wrong/missing
      else if (!username) reason = 'no_username';
      if (reason === 'enc_key') {
        this.log.error(
          `Central bot token is set but could not be decrypted — CONFIG_ENC_KEY is ` +
            `${hasConfigEncKey() ? 'set but does NOT match admin/CEO' : 'MISSING'} in this terminal. ` +
            `Telegram 2FA stays "bot not configured" until it matches.`,
        );
      } else if (reason === 'no_token') {
        this.log.warn('Central bot token (telegram_bot_token) is not set in azs_erp_admin.app_settings.');
      } else if (reason === 'no_username') {
        this.log.warn('Central bot username (telegram_bot_username) is not set in azs_erp_admin.app_settings.');
      }
      cfg = { token, username, reason };
    } catch (e: any) {
      this.log.warn(`bot config read failed: ${e.message}`);
      cfg = { token: null, username: null, reason: 'no_token' };
    }
    this.botCache = { at: now, cfg };
    return cfg;
  }

  /** Admin-managed OTP messaging (`telegram_messaging.otp`), with safe defaults
   *  for missing/partial rows. Cached briefly. */
  async otpSettings(): Promise<OtpSettings> {
    // No central bot (and no central DB to read) outside multi-tenant mode — the
    // defaults keep terminal OTP off, so login stays password-only on-prem.
    if (!this.multiTenant) return DEFAULT_OTP;
    const now = Date.now();
    if (this.otpCache && now - this.otpCache.at < TelegramService.CACHE_TTL_MS) return this.otpCache.cfg;
    let cfg: OtpSettings = DEFAULT_OTP;
    try {
      const raw = await this.registry.getAppSetting('telegram_messaging');
      if (raw) {
        const otp = (JSON.parse(raw)?.otp ?? {}) as Partial<OtpSettings>;
        const ttl = Number(otp.ttlSeconds);
        cfg = {
          ttlSeconds: Number.isFinite(ttl) && ttl >= 60 && ttl <= 3600 ? Math.round(ttl) : DEFAULT_OTP.ttlSeconds,
          template: {
            uz: otp.template?.uz?.trim() ? otp.template.uz : DEFAULT_OTP.template.uz,
            ru: otp.template?.ru?.trim() ? otp.template.ru : DEFAULT_OTP.template.ru,
          },
          terminalEnabled: typeof otp.terminalEnabled === 'boolean' ? otp.terminalEnabled : DEFAULT_OTP.terminalEnabled,
        };
      }
    } catch (e: any) {
      this.log.warn(`otp settings read failed: ${e.message}`);
    }
    this.otpCache = { at: now, cfg };
    return cfg;
  }

  /** Support contact URL for the terminal sidebar's "Murojaat qilish" link.
   *  Reads the admin-configured support bot username (`support_bot_username`,
   *  azs_erp_admin.app_settings) and builds `https://t.me/<username>`.
   *
   *  Deliberately NOT gated on `multiTenant`: this only reads one plaintext key
   *  from the central key/value store (no tenant resolution involved), so it
   *  works whenever an admin panel shares this MySQL — including the local
   *  single-DB dev setup. When there's no reachable central DB (true on-prem) or
   *  the key is unset, it falls back to DEFAULT_SUPPORT_URL. Cached briefly so a
   *  missing central DB isn't probed on every render. */
  async supportContactUrl(): Promise<string> {
    const now = Date.now();
    if (this.supportCache && now - this.supportCache.at < TelegramService.CACHE_TTL_MS) return this.supportCache.url;
    let url = TelegramService.DEFAULT_SUPPORT_URL;
    try {
      const raw = await this.registry.getAppSetting('support_bot_username');
      const username = raw ? raw.trim().replace(/^@/, '') : '';
      if (username) url = `https://t.me/${username}`;
    } catch (e: any) {
      this.log.warn(`support contact read failed: ${e.message}`);
    }
    this.supportCache = { at: now, url };
    return url;
  }

  async chatId(slug: string, userId: string): Promise<string | null> {
    if (!this.multiTenant) return null;
    return this.registry.getTerminalLinkChatId(slug, userId).catch(() => null);
  }

  async isLinked(slug: string, userId: string): Promise<boolean> {
    return (await this.chatId(slug, userId)) != null;
  }

  /** Status + a fresh deep link for the user-detail 2FA panel. `available` is
   *  false unless multi-tenant AND the admin enabled terminal OTP. */
  async linkState(slug: string | null, userId: string): Promise<TelegramLinkState> {
    const off: TelegramLinkState = { available: false, botConfigured: false, reason: null, linked: false, linkUrl: null };
    if (!this.multiTenant || !slug) return off;
    const settings = await this.otpSettings();
    if (!settings.terminalEnabled) return off;

    const { token, username, reason } = await this.botConfig();
    const botConfigured = !!token && !!username;
    const linked = await this.isLinked(slug, userId);
    let linkUrl: string | null = null;
    if (botConfigured && !linked) {
      const code = signTerminalLinkCode(slug, userId);
      if (code) linkUrl = `https://t.me/${username}?start=${code}`;
    }
    return { available: true, botConfigured, reason: botConfigured ? null : reason, linked, linkUrl };
  }

  async unlink(slug: string, userId: string): Promise<void> {
    await this.registry.deleteTerminalLink(slug, userId);
  }

  /** Which users in the current tenant have linked Telegram 2FA — for the Users
   *  list column. `available` mirrors {@link linkState} (multi-tenant + admin
   *  enabled) so the column hides entirely when terminal OTP isn't in use. */
  async listLinked(slug: string | null): Promise<{ available: boolean; linkedUserIds: string[] }> {
    if (!this.multiTenant || !slug) return { available: false, linkedUserIds: [] };
    const settings = await this.otpSettings();
    if (!settings.terminalEnabled) return { available: false, linkedUserIds: [] };
    const linkedUserIds = await this.registry.getLinkedTerminalUserIds(slug).catch(() => []);
    return { available: true, linkedUserIds };
  }

  /** DM a login OTP to the user's linked private chat via the central bot, using
   *  the admin-managed template. Returns false if the bot isn't configured or
   *  Telegram rejects the send. */
  async sendOtp(chatId: string, code: string, lang: 'uz' | 'ru'): Promise<boolean> {
    const { token } = await this.botConfig();
    if (!token) return false;
    const settings = await this.otpSettings();
    const tpl = lang === 'ru' ? settings.template.ru : settings.template.uz;
    const text = renderTemplate(tpl, { code, minutes: String(Math.round(settings.ttlSeconds / 60)) });
    try {
      const r = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          chat_id: chatId,
          text,
          parse_mode: 'HTML',
          disable_web_page_preview: true,
        }),
      });
      return r.ok;
    } catch (e: any) {
      this.log.warn(`OTP send failed: ${e.message}`);
      return false;
    }
  }
}
