# AZS ERP — LPG Gas Station ERP

Offline-first ERP for an LPG (auto-gas) filling station, designed to run on a single Windows 10/11 monoblock.

- **Backend:** NestJS · TypeORM · MySQL · JWT (httpOnly + SameSite) · WebSocket gateway
- **Frontend:** React 18 · Vite · Radix UI · Zustand · i18n (uz / ru) · dark/light
- **Hardware:** Techno-UZSG-01 (UZSG-1 / Iskra 1.72) pump columns over a USB ↔ COM adapter — `serialport`
- **Security:** OWASP-aware — Helmet, CSRF, rate-limit, Argon2id, audit logs, soft-delete
- **Build:** Backend bytecode-pkg + JS obfuscator, frontend obfuscator + minification

## Project layout

```
azs-erp/
├── backend/   NestJS API + WebSocket + Serial bridge + Sync worker
├── frontend/  React SPA (Vite)
└── package.json (npm workspaces)
```

## Quick start (development)

```bash
# 1. Install
npm install

# 2. MySQL
#   create database `azs_erp` with utf8mb4
#   copy backend/.env.example -> backend/.env and edit

# 3. Run both apps
npm run dev
```

Backend: http://localhost:3001  
Frontend: http://localhost:5173  

Default admin (created on first run): `admin` / `Admin@12345` — **change immediately**.

## Production build (Windows monoblock)

```bash
npm run build:obfuscate
# package backend with `pkg` to a single .exe (see backend/scripts/pack.md)
# frontend dist is served by NestJS static module
```

## Feature map

| Menu | Highlights |
|------|------------|
| Dashboard | Real-time pump monitoring (WS), filling-order modal (sum→liters / liters→sum), tank level, shifts, online operators |
| Sales | Per-transaction table, fast-range datepicker, per-shift / per-pump filter, export |
| Shift mgmt | Auto-rotation schedule, manual open/close, precheck (active filling alert), comments |
| Attendance | Operator check-in/out, breaks, monthly report |
| Users | CRUD, soft-delete, role assignment, password reset, force-logout |
| Corporate clients | Cards with payable/paid charts, statement, balance |
| Corporate refuels | Per-vehicle log, paid/debt status, history |
| Contracts | Numbering, expiry alerts, attachments |
| Statistics | Charts per shift / day / week / month / year / pump / tank, export PNG/Excel/PDF |
| Columns | Number, name, COM port, baudrate, active/deactive (with comment), connection status |
| Expenses | Daily expenses with categories per shift |
| Tank | LPG ёмкость events — deliveries, manual adjustments, inventory; running snapshot |
| Audit log | Admin-only journal of every non-GET API call (user, IP, payload, ms) |
| Settings | Company, current tank level, price/L (with active-filling guard), language, theme, sync toggle/period |
| Roles & permissions | per-page / per-feature read/write/delete grants, custom roles |

## Security checklist

- httpOnly + `SameSite=Strict` JWT, short access + rotating refresh
- Argon2id password hashing
- Helmet, CSRF (double submit cookie), CORS strict
- Rate-limit per IP + per user, login throttle, lockout
- Input validation (class-validator), output serialization
- Audit log of every write/login/permission change
- Soft-delete only (paranoid columns)
- Foreign-key constraints **disabled** (per requirement) — integrity enforced in service layer
- All hot columns indexed

## Сync mode

If `settings.syncEnabled = true`, a cron worker pushes deltas (sales, refuels, expenses, attendance, audit) to the configured remote endpoint at the chosen period (`per_shift` or every N hours).

## License

Proprietary — internal.
