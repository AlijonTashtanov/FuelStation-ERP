/**
 * Which database engine this process uses, read once at module load.
 *
 *   mysql     → cloud + current single-DB deployments (default; unchanged).
 *   sqlcipher → edge monoblock: embedded, encrypted-at-rest SQLite file
 *               (better-sqlite3-multiple-ciphers). Enables a one-click .exe with
 *               no MySQL service (Faza D).
 *
 * Driver-aware column types key off `isSqlite` (e.g. the BaseEntity PK is
 * INTEGER on SQLite — which only allows AUTOINCREMENT on an integer PK — vs
 * BIGINT on MySQL). The local PK differs per engine; `syncId` is the stable
 * cross-DB key, so this divergence is safe.
 */
export type DbDriver = 'mysql' | 'sqlcipher';

export const DB_DRIVER: DbDriver =
  String(process.env.DB_DRIVER ?? 'mysql').toLowerCase() === 'sqlcipher' ? 'sqlcipher' : 'mysql';

export const isSqlite = DB_DRIVER === 'sqlcipher';

/** Driver-aware auto-increment PK options. SQLite needs an INTEGER PK for
 *  AUTOINCREMENT; MySQL keeps unsigned BIGINT. Use as
 *  `@PrimaryGeneratedColumn(PK_OPTS)` so every table's PK is portable. */
export const PK_OPTS = (isSqlite
  ? { type: 'integer' }
  : { type: 'bigint', unsigned: true }) as { type: 'integer' } | { type: 'bigint'; unsigned: true };
