import { ConfigService } from '@nestjs/config';
import { TypeOrmModuleOptions } from '@nestjs/typeorm';
import { DataSource, DataSourceOptions } from 'typeorm';
import * as path from 'path';
import * as dotenv from 'dotenv';
import { FillialSubscriber } from '../common/subscribers/fillial.subscriber';
import { SyncStampSubscriber } from '../common/sync/sync-stamp.subscriber';
import { SyncOutboxSubscriber } from '../common/sync/sync-outbox.subscriber';

dotenv.config();

export const typeOrmFactory = (config: ConfigService): TypeOrmModuleOptions => ({
  type: 'mysql',
  host: config.get('DB_HOST'),
  port: Number(config.get('DB_PORT') || 3306),
  username: config.get('DB_USERNAME'),
  password: config.get('DB_PASSWORD'),
  database: config.get('DB_DATABASE'),
  charset: 'utf8mb4_unicode_ci',
  synchronize: true, // single-tenant monoblock; safer than risking out-of-sync schema
  // NOTE: Foreign keys intentionally NOT registered (per requirement).
  //       We rely on indexed columns + service-layer integrity checks.
  autoLoadEntities: true,
  // Stamps fillialId + syncId on insert; records station-owned writes to the
  // outbox (edge only — see SyncOutboxSubscriber's role gate).
  subscribers: [FillialSubscriber, SyncStampSubscriber, SyncOutboxSubscriber],
  logging: ['error', 'warn'],
  extra: {
    connectionLimit: 20,
    waitForConnections: true,
  },
});

export const dataSource = new DataSource({
  type: 'mysql',
  host: process.env.DB_HOST,
  port: Number(process.env.DB_PORT || 3306),
  username: process.env.DB_USERNAME,
  password: process.env.DB_PASSWORD,
  database: process.env.DB_DATABASE,
  entities: [path.join(__dirname, '..', '**', '*.entity.{ts,js}')],
  migrations: [path.join(__dirname, 'migrations', '*.{ts,js}')],
} as DataSourceOptions);
