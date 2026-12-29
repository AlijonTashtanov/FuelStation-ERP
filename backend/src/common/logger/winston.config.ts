import * as winston from 'winston';
import 'winston-daily-rotate-file';
import * as path from 'path';
import * as fs from 'fs';
import { currentTenantDb } from '../tenant/tenant-context';
import { EdgeErrorTransport } from '../error-report/edge-error-transport';

export const LOG_DIR = path.resolve(process.cwd(), 'logs');

if (!fs.existsSync(LOG_DIR)) {
  fs.mkdirSync(LOG_DIR, { recursive: true });
}

/** Stamp the active tenant DB (from the per-request/-job ALS context) onto every
 *  log record, so a single shared process's output stays attributable per tenant.
 *  Null outside any tenant scope (early boot, un-wrapped background work). */
const tenantFormat = winston.format((info) => {
  info.tenant = currentTenantDb() ?? undefined;
  return info;
});

const baseFormat = winston.format.combine(
  tenantFormat(),
  winston.format.timestamp({ format: 'YYYY-MM-DD HH:mm:ss.SSS' }),
  winston.format.errors({ stack: true }),
  winston.format.splat(),
  winston.format.json(),
);

const consoleFormat = winston.format.combine(
  tenantFormat(),
  winston.format.colorize(),
  winston.format.timestamp({ format: 'YYYY-MM-DD HH:mm:ss' }),
  winston.format.printf(({ timestamp, level, message, context, stack, tenant }) => {
    const t = tenant ? ` [${tenant}]` : '';
    const ctx = context ? ` [${context}]` : '';
    // nest-winston hands `stack` over as a one-element ARRAY on every error()
    // (`[trace]`, or `[err.stack]` for an Error). For a plain-string log.error
    // that element is undefined, and `stack ?? message` kept the array — so the
    // console printed an EMPTY line for every `log.error('text')` (the JSON file
    // logs were unaffected). Unwrap the array and fall back to the message.
    const trace = Array.isArray(stack) ? stack.find(Boolean) : stack;
    const msg = trace ?? message;
    return `${timestamp} ${level}${t}${ctx} ${msg}`;
  }),
);

const errorRotate = new (winston.transports as any).DailyRotateFile({
  dirname: LOG_DIR,
  filename: 'error-%DATE%.log',
  datePattern: 'YYYY-MM-DD',
  level: 'error',
  maxFiles: '90d',
  zippedArchive: false,
  format: baseFormat,
});

// Full application log (info+), daily-rotated with 90-day retention — the
// durable, self-managed counterpart to the Tauri launcher's single ever-growing
// `edge.log` stdout capture. No `level` → inherits the logger level (info, or
// debug when LOG_LEVEL=debug), so this file carries the same stream the console
// shows. Rolls at local midnight; 90d matches the error log (monoblock has ample
// disk). The launcher's edge.log stays as the pre-logger crash safety net.
const combinedRotate = new (winston.transports as any).DailyRotateFile({
  dirname: LOG_DIR,
  filename: 'combined-%DATE%.log',
  datePattern: 'YYYY-MM-DD',
  maxFiles: '90d',
  zippedArchive: false,
  format: baseFormat,
});

export const winstonOptions: winston.LoggerOptions = {
  // Default 'info' (debug-level wire traces stay silent). Override with
  // LOG_LEVEL=debug to surface per-frame TX/RX and other debug logs.
  level: process.env.LOG_LEVEL || 'info',
  transports: [
    new winston.transports.Console({ format: consoleFormat }),
    combinedRotate,
    errorRotate,
    // Edge-only: forward every error log to the cloud (→ Telegram). Inert unless
    // SYNC_ROLE=edge AND the sync endpoint is configured, so cloud / legacy /
    // standalone deployments are byte-for-byte unaffected.
    ...(EdgeErrorTransport.active ? [new EdgeErrorTransport()] : []),
  ],
};

/**
 * Absolute path to the error log file for a given date (YYYY-MM-DD).
 */
export function errorLogPathForDate(date: string): string {
  return path.join(LOG_DIR, `error-${date}.log`);
}

/**
 * Absolute path to the full (combined) log file for a given date (YYYY-MM-DD).
 */
export function combinedLogPathForDate(date: string): string {
  return path.join(LOG_DIR, `combined-${date}.log`);
}
