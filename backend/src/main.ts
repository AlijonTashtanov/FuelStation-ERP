import 'reflect-metadata';
// MUST stay the first app import: unwraps DPAPI-protected secrets into
// process.env before app.module's import-time ConfigModule validation runs
// (see edge-secret-store-boot.ts for the full story).
import './common/crypto/edge-secret-store-boot';
import { NestFactory } from '@nestjs/core';
import { ValidationPipe, Logger } from '@nestjs/common';
import { NestExpressApplication } from '@nestjs/platform-express';
import { ConfigService } from '@nestjs/config';
import { WinstonModule } from 'nest-winston';
import cookieParser from 'cookie-parser';
import helmet from 'helmet';
import compression from 'compression';
import express from 'express';
import { AppModule } from './app.module';
import { HttpExceptionFilter } from './common/filters/http-exception.filter';
import { AuditInterceptor } from './common/interceptors/audit.interceptor';
import { HttpLoggerInterceptor } from './common/interceptors/http-logger.interceptor';
import { AuditService } from './modules/audit/audit.service';
import { ErrorReportService } from './common/error-report/error-report.service';
import { winstonOptions } from './common/logger/winston.config';
import { isEdge } from './common/sync/sync-role';
import { startStallMonitor } from './common/diag/stall-recorder';
import { anydeskId } from './common/error-report/anydesk-id';

async function bootstrap() {
  const winstonLogger = WinstonModule.createLogger(winstonOptions);

  process.on('uncaughtException', (err) => {
    winstonLogger.error?.(`uncaughtException: ${err.stack ?? err.message}`, 'Process');
  });
  process.on('unhandledRejection', (reason: any) => {
    const msg = reason?.stack ?? String(reason);
    winstonLogger.error?.(`unhandledRejection: ${msg}`, 'Process');
  });

  const app = await NestFactory.create<NestExpressApplication>(AppModule, {
    bufferLogs: true,
    logger: winstonLogger,
  });
  const config = app.get(ConfigService);
  const logger = new Logger('Bootstrap');

  // Funnel process-level crashes to the Telegram error topic too (the interceptor
  // only sees request-scoped errors). Best-effort, on top of the winston logging above.
  const errorReporter = app.get(ErrorReportService);
  process.on('uncaughtException', (err) => errorReporter.reportError(err, { op: 'uncaughtException' }));
  process.on('unhandledRejection', (reason) => errorReporter.reportError(reason, { op: 'unhandledRejection' }));

  app.set('trust proxy', 1);
  // Disable ETag on JSON API responses. Express defaults to weak ETags on GET
  // replies, but our payloads (shift precheck, columns, sales) are dynamic —
  // a 304 served from a stale browser cache delivers an empty body to axios,
  // breaking flows like "close shift" that depend on the parsed JSON.
  app.set('etag', false);
  // Bump body limit from the 100kb default — the Statistics "full report"
  // POST embeds 6 base64-encoded chart PNGs in the JSON body, which can total
  // 1–3 MB depending on chart density.
  app.use(express.json({ limit: '10mb' }));
  app.use(express.urlencoded({ limit: '10mb', extended: true }));
  app.use(cookieParser());
  app.use(
    helmet({
      crossOriginResourcePolicy: { policy: 'same-site' },
      contentSecurityPolicy:
        config.get('NODE_ENV') === 'production' ? undefined : false,
    }),
  );
  app.use(compression());

  app.enableCors({
    origin: (config.get<string>('CORS_ORIGINS') || '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean),
    credentials: true,
    methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
  });

  app.useGlobalPipes(
    new ValidationPipe({
      whitelist: true,
      forbidNonWhitelisted: true,
      transform: true,
      transformOptions: { enableImplicitConversion: true },
    }),
  );

  app.useGlobalFilters(new HttpExceptionFilter());
  app.useGlobalInterceptors(
    new HttpLoggerInterceptor(),
    new AuditInterceptor(app.get(AuditService)),
  );

  app.setGlobalPrefix('api');

  // Fire OnModuleDestroy on SIGTERM/SIGINT (watch-mode restart) so the serial
  // port is released before the next instance boots — avoids "Access denied".
  app.enableShutdownHooks();

  const port = Number(config.get('PORT') || 3001);
  // Bind edge to LOOPBACK only: the monoblock's UI is the Tauri webview, which
  // talks to 127.0.0.1 — nothing legitimately reaches the panel over the LAN, and
  // COOKIE_SECURE=false means a LAN listener could sniff the session cookie over
  // plain http. Cloud keeps 0.0.0.0 (it sits behind nginx). Override with
  // BIND_HOST if a station genuinely needs LAN access (e.g. a second viewer).
  const host = String(config.get('BIND_HOST') || '').trim() || (isEdge ? '127.0.0.1' : '0.0.0.0');
  await app.listen(port, host);
  logger.log(`Benzin ERP backend running on http://localhost:${port}/api (bound ${host})`);
  // Edge: name the cause of a backend stall (≥ 1 s) in the log — the pump link's keepalives stand still
  // with the loop, and stations stalled 1–7 s with no line to explain it (asaka 2026-11-08..10).
  if (isEdge) {
    startStallMonitor(new Logger('EventLoop'));
    // Which AnyDesk id the Telegram alerts will carry (anydesk-id.ts), or that this station has none.
    const ad = anydeskId();
    new Logger('Edge').log(ad ? `AnyDesk id ${ad.id} (${ad.source})` : 'AnyDesk id: not found — alerts carry none');
  }
}

bootstrap().catch(async (err) => {
  // A failure DURING bootstrap (e.g. validateEnv rejecting a placeholder secret,
  // or AppModule init) happens before the DI ErrorReportService / process handlers
  // are wired, so it never reaches Telegram. Report it standalone, then exit.
  // eslint-disable-next-line no-console
  console.error(`[${new Date().toISOString()}] Bootstrap failed:`, err);
  const { reportBootFailure } = await import('./common/error-report/boot-report');
  await reportBootFailure(err, 'boot: bootstrap()');
  process.exit(1);
});
