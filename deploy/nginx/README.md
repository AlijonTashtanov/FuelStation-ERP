# Nginx — AZS ERP multi-tenant

Three vhosts, one wildcard TLS cert. nginx `server_name` precedence makes the
exact names (`ceo`, `admin`) win over the terminal wildcard.

Files are named after their domain.

| File | server_name | Upstream | App |
|------|-------------|----------|-----|
| `azs-erp.uz.conf`       | `*.azs-erp.uz` (wildcard) | 127.0.0.1:**3001** | Terminal (NestJS + React SPA). Tenant resolved from subdomain. |
| `ceo.azs-erp.uz.conf`   | `ceo.azs-erp.uz`          | 127.0.0.1:**3100** | CEO panel (Next.js). Tenant resolved at login. |
| `admin.azs-erp.uz.conf` | `admin.azs-erp.uz`        | 127.0.0.1:**3200** | Admin control plane (Next.js). **IP-allowlist it.** |

**Logs** (`/var/log/nginx/`): `ceo.azs-erp.uz.{access,error}.log`,
`admin.azs-erp.uz.{access,error}.log`. The terminal writes **per-tenant** logs —
one file per subdomain:
- `tenants/$host.access.log` — all requests (e.g. `tenants/demo.azs-erp.uz.access.log`).
- `tenants/$host.error.log` — only 4xx/5xx requests for that tenant (derived via
  `access_log … if=$azserp_is_error`, since `error_log` can't use variables).
  This is the file to grep for "which client is erroring?".

Low-level nginx worker errors (SSL, upstream-down) can't be split by host, so they
share `azs-erp.uz.error.log`. Deep app stack traces live in the NestJS logs.

Routing: `demo.azs-erp.uz`, `ten1.azs-erp.uz`, … → terminal (3001). `ceo.…` → CEO.
`admin.…` → admin. A **new client needs NO nginx change** — the wildcard already
covers any new tenant subdomain.

## One-time setup

1. **Wildcard DNS:** `*.azs-erp.uz  A  <server-ip>` (+ apex `azs-erp.uz`).
2. **Wildcard TLS** (DNS-01, since HTTP-01 can't issue wildcards):
   ```bash
   certbot certonly --manual --preferred-challenges dns -d 'azs-erp.uz' -d '*.azs-erp.uz'
   ```
   → `/etc/letsencrypt/live/azs-erp.uz/` (all three configs point here).
3. Per-tenant log dir + symlink + reload:
   ```bash
   mkdir -p /var/log/nginx/tenants     # per-subdomain access logs (terminal)
   ln -s /etc/nginx/sites-available/azs-erp.uz.conf       /etc/nginx/sites-enabled/
   ln -s /etc/nginx/sites-available/ceo.azs-erp.uz.conf   /etc/nginx/sites-enabled/
   ln -s /etc/nginx/sites-available/admin.azs-erp.uz.conf /etc/nginx/sites-enabled/
   nginx -t && systemctl reload nginx
   ```

## Security notes

- **admin.azs-erp.uz:** uncomment the `allow/deny` IP block in
  `admin.azs-erp.uz.conf` (office/VPN only). Optionally add HTTP Basic auth.
- **Terminal in multi-tenant mode:** set `COOKIE_DOMAIN=` EMPTY in `backend/.env`
  (host-only cookies → per-subdomain session isolation). `proxy_set_header Host
  $host` (already present) is required so the backend can read the subdomain.
- Replaces the old per-tenant `democeo.azs-erp.uz` vhost with single `ceo.…`.
