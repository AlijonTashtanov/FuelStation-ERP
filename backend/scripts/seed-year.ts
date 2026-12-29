/**
 * seed-year.ts — tenant business-data seeder.
 *
 * Seeds a tenant's EXISTING fillials (branches) with N years of realistic
 * business data (shifts, sales, corporate refuels, payments, expenses,
 * attendance, tank deliveries, clients, contracts, retail-price history with an
 * evolving price). Every business row is
 * stamped with its `fillialId`, so the CEO panel's per-branch filter works.
 * The tenant must already have its branches provisioned — the seeder errors out
 * if the target DB has no fillials.
 *
 * Built against the CURRENT entities (per-fillial Settings, Sale.costPerLiter,
 * etc.) — unlike the older seed-demo/seed-massive which predate the fillial model.
 *
 * ADDITIVE on infra: it does NOT touch the tenant's admin user, roles,
 * permissions, fillials, settings or fuel_columns — it reuses the existing
 * super-admin + an Operator role and only (re)creates its own `seedop_*`
 * operators. It DOES reset the business data (sales/shifts/refuels/expenses/…)
 * so re-runs are clean and idempotent.
 *
 * Tunable via env:
 *   SEED_DB_NAME=demo_azs_erp     # target tenant database (REQUIRED)
 *   SEED_YEARS=5                  # years of history (DEFAULT 5; years*365 days)
 *   SEED_DAYS=400                 # days of history (overrides SEED_YEARS when set)
 *   SEED_SHIFTS_PER_DAY=2
 *   SEED_CLIENTS_PER_FILLIAL=25
 *   SEED_PRICE=7000               # retail price for a branch whose Settings has none
 *   SEED_RNG=20260613             # deterministic seed
 *
 * Run:  npx ts-node -r tsconfig-paths/register scripts/seed-year.ts
 *   or: npm run seed:year
 *
 * Seed the DEMO tenant (branches already provisioned) — 5 years is the default:
 *   SEED_DB_NAME=demo_azs_erp npm run seed:year
 */
import 'reflect-metadata';
import * as path from 'path';
import * as dotenv from 'dotenv';
import * as argon2 from 'argon2';
import * as mysql from 'mysql2/promise';
import { DataSource, In, IsNull, Not } from 'typeorm';

import { Settings } from '../src/modules/settings/settings.entity';
import { Role } from '../src/modules/roles/role.entity';
import { User } from '../src/modules/users/user.entity';
import { Fillial } from '../src/modules/fillials/fillial.entity';
import { TerminalState } from '../src/modules/fillials/terminal-state.entity';
import { FuelColumn } from '../src/modules/columns/column.entity';
import { CorporateClient, ClientVehicle, ClientPayment } from '../src/modules/clients/client.entity';
import { Contract } from '../src/modules/contracts/contract.entity';
import { Sale, PaymentMethod } from '../src/modules/sales/sale.entity';
import { ClientRefuel } from '../src/modules/refuels/refuel.entity';
import { Shift } from '../src/modules/shifts/shift.entity';
import { TankEvent } from '../src/modules/tank/tank-event.entity';
import { Expense, ExpenseCategory } from '../src/modules/expenses/expense.entity';
import { AttendanceRecord } from '../src/modules/attendance/attendance.entity';
import { PriceHistory } from '../src/modules/settings/price-history.entity';

dotenv.config({ path: path.join(__dirname, '..', '.env') });

const DB_NAME = process.env.SEED_DB_NAME || 'demo_azs_erp';
const SEED = Number(process.env.SEED_RNG || 20260613);
// History length: SEED_DAYS wins when set; otherwise SEED_YEARS (default 5).
const YEARS = Number(process.env.SEED_YEARS || 5);
const DAYS = process.env.SEED_DAYS ? Number(process.env.SEED_DAYS) : Math.round(YEARS * 365);
const SHIFTS_PER_DAY = Number(process.env.SEED_SHIFTS_PER_DAY || 2);
const CLIENTS_PER_FILLIAL = Number(process.env.SEED_CLIENTS_PER_FILLIAL || 25);

// -------- Deterministic RNG --------
class Rng {
  private s: number;
  constructor(seed: number) { this.s = (seed >>> 0) || 1; }
  next() { this.s = (Math.imul(this.s, 1664525) + 1013904223) >>> 0; return this.s / 0x100000000; }
  int(min: number, max: number) { return Math.floor(this.next() * (max - min + 1)) + min; }
  pick<T>(arr: T[]): T { return arr[this.int(0, arr.length - 1)]; }
  bool(p = 0.5) { return this.next() < p; }
  float(min: number, max: number, dec = 2) { return +(min + this.next() * (max - min)).toFixed(dec); }
  weighted<T>(items: [T, number][]): T {
    const total = items.reduce((a, [, w]) => a + w, 0);
    let r = this.next() * total;
    for (const [v, w] of items) { r -= w; if (r <= 0) return v; }
    return items[items.length - 1][0];
  }
}

// -------- Static lists --------
const FIRST = ['Alisher','Bekzod','Dilshod','Eldor','Farrux','Gulnora','Hamid','Ilyos','Javlon','Kamol','Lola','Murod','Nargiza','Otabek','Pulat','Qodir','Rustam','Sardor'];
const LAST = ['Karimov','Yusupov','Akhmedov','Tursunov','Soliyev','Rakhmonov','Mirzaev','Olimov','Ergashev','Nazarov','Khasanov','Komilov'];
const CO_PREFIX = ['MChJ','OK','XK','QK','XT'];
const CO_SUFFIX = ['Logistics','Transport','Trade','Auto','Group','Service','Holding','Express'];
const MODELS = ['Cobalt','Nexia','Damas','Lacetti','Captiva','Spark','Malibu','Tracker','Onix','Tahoe'];
const STREETS = ['Mustaqillik','Amir Temur','Bobur','Navoiy','Furqat','Shahrisabz','Beruniy','Yangi Hayot'];
const REGIONS = ['01','10','20','25','30','40','50','60','70','75','80','85','90'];
const SUPPLIERS = ['GazNeft LLC','UzGazTrade','LPG Express','SaykalGaz','PetroChim'];
const EXP_CATS: ExpenseCategory[] = ['utility','salary','maintenance','supplies','tax','other'];
const EXP_TITLES: Record<ExpenseCategory, string[]> = {
  utility: ['Electricity bill','Water bill','Internet','Heating'],
  salary: ['Operator salary advance','Accountant payroll','Cleaner salary'],
  maintenance: ['Pump calibration','Generator repair','Signage repair','Compressor service'],
  supplies: ['Printer paper','Receipt rolls','Cleaning supplies','Office water'],
  tax: ['Quarterly VAT','Local tax','Property tax'],
  other: ['Bank fee','Security service','Miscellaneous'],
};

/** Default retail price (so'm/L) for a fillial whose Settings row has none yet. */
const DEFAULT_PRICE = Number(process.env.SEED_PRICE || 7000);

/** Wholesale cost as a fraction of the retail price at the time of each delivery,
 *  so the cost basis ALWAYS tracks below the price (a healthy ~25% gross margin)
 *  instead of staying flat while the price drifts up — otherwise historical
 *  low-price periods would show a loss (price < cost). 0.75 → 25% gross. */
const COST_RATIO = Number(process.env.SEED_COST_RATIO || 0.75);

function fmtDate(d: Date) {
  const p = (n: number) => n.toString().padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth()+1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

/** A single retail-price change over the seeded timeline. */
type PriceChange = { at: Date; oldPrice: number; newPrice: number };
/** Evolving price model for one branch: the active price at any date plus the
 *  list of changes (each becomes a price_history row). */
type PriceSchedule = { priceAt: (d: Date) => number; changes: PriceChange[] };

/**
 * Build a realistic, monotonic-ish price timeline that ENDS at `finalPrice`
 * (the branch's current Settings price) so the demo stays consistent with the
 * live settings. Fuel prices drift mostly upward, so earlier prices are lower;
 * an occasional dip keeps it believable. Deterministic via `rng`.
 *
 * Returns `priceAt(date)` (active price for any sale/shift timestamp) and the
 * ordered `changes` — each a (oldPrice → newPrice) event we record in
 * price_history with full shift/operator/user context.
 */
function buildPriceSchedule(finalPrice: number, start: Date, end: Date, rng: Rng): PriceSchedule {
  const spanDays = Math.max(1, Math.round((end.getTime() - start.getTime()) / 86_400_000));
  // ~one change every ~150 days, clamped so short and multi-year windows both
  // get a sensible number of steps.
  const K = Math.max(2, Math.min(16, Math.round(spanDays / 150)));
  const floor = Math.max(1000, Math.round(finalPrice * 0.45));

  // Change timestamps (avoid the very first days), sorted ascending.
  const times: Date[] = [];
  for (let i = 0; i < K; i++) {
    const off = rng.int(Math.max(1, Math.floor(spanDays * 0.03)), Math.max(1, spanDays - 1));
    const at = new Date(start); at.setDate(at.getDate() + off);
    at.setHours(rng.int(8, 18), rng.int(0, 59), 0, 0);
    times.push(at);
  }
  times.sort((a, b) => a.getTime() - b.getTime());

  // Signed deltas — mostly up, sometimes down. p0 = finalPrice − Σδ so the last
  // step naturally lands near finalPrice (and the last change is forced exactly).
  const deltas: number[] = [];
  for (let i = 0; i < K; i++) deltas.push(rng.bool(0.15) ? -rng.int(50, 250) : rng.int(100, 500));
  let drift = deltas.reduce((a, b) => a + b, 0);
  let p0 = finalPrice - drift;
  if (p0 < floor && drift > 0) {
    const scale = Math.max(0, (finalPrice - floor) / drift);
    for (let i = 0; i < K; i++) deltas[i] = Math.round(deltas[i] * scale);
    drift = deltas.reduce((a, b) => a + b, 0);
    p0 = finalPrice - drift;
  }
  p0 = Math.max(floor, Math.round(p0));

  // points[0] is the starting price active from `start`; each subsequent point
  // is a confirmed change. priceAt() returns the latest point ≤ the date.
  const points: { at: Date; price: number }[] = [{ at: new Date(start), price: p0 }];
  const changes: PriceChange[] = [];
  let cur = p0;
  for (let i = 0; i < K; i++) {
    const target = i === K - 1 ? finalPrice : cur + deltas[i];
    const np = Math.max(floor, Math.round(target));
    if (np !== cur) {
      changes.push({ at: times[i], oldPrice: cur, newPrice: np });
      points.push({ at: times[i], price: np });
      cur = np;
    }
  }

  const priceAt = (d: Date): number => {
    let price = points[0].price;
    for (const pt of points) { if (pt.at.getTime() <= d.getTime()) price = pt.price; else break; }
    return price;
  };
  return { priceAt, changes };
}

async function ensureDb() {
  const conn = await mysql.createConnection({
    host: process.env.DB_HOST,
    port: Number(process.env.DB_PORT || 3306),
    user: process.env.DB_USERNAME,
    password: process.env.DB_PASSWORD,
  });
  await conn.query(`CREATE DATABASE IF NOT EXISTS \`${DB_NAME}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`);
  await conn.end();
}

/** Wipe BUSINESS data — but NEVER users/roles/permissions, and NEVER the
 *  tenant's fillials, settings, terminal_state or fuel_columns. We seed INTO the
 *  pre-provisioned branches, so their config survives every reseed. */
async function resetBusiness(ds: DataSource) {
  const tables = [
    'sales','client_refuels','client_payments','client_vehicles','contracts','corporate_clients',
    'shift_comments','shifts','attendance_records','expenses','tank_events','price_history',
  ];
  await ds.query('SET FOREIGN_KEY_CHECKS=0');
  for (const t of tables) {
    try { await ds.query(`TRUNCATE TABLE \`${t}\``); } catch { /* table may not exist yet */ }
  }
  await ds.query('SET FOREIGN_KEY_CHECKS=1');
  // Remove only OUR previously-seeded operators (keeps the real admin + any real users).
  await ds.query(`DELETE FROM users WHERE username LIKE 'seedop\\_%'`);
}

async function insertBatched<T>(repo: any, rows: T[], size = 200) {
  for (let i = 0; i < rows.length; i += size) await repo.insert(rows.slice(i, i + size));
}

/** One branch to seed into — either discovered (existing) or from the preset. */
type Branch = { id: string; name: string; code: string; price: number };

async function main() {
  console.log(`[seed-year] target DB: ${DB_NAME}`);
  await ensureDb();

  const ds = new DataSource({
    type: 'mysql',
    host: process.env.DB_HOST,
    port: Number(process.env.DB_PORT || 3306),
    username: process.env.DB_USERNAME,
    password: process.env.DB_PASSWORD,
    database: DB_NAME,
    charset: 'utf8mb4_unicode_ci',
    synchronize: true, // ensure schema exists / is current
    entities: [path.join(__dirname, '..', 'src', '**', '*.entity.{ts,js}')],
    logging: ['error'],
  });
  await ds.initialize();
  console.log(`[seed-year] connected, schema synced`);

  // Seed INTO the tenant's already-provisioned fillials (the demo tenant has
  // its branches created up front). The branches/settings/columns are kept.
  const existing = await ds.getRepository(Fillial).find({ where: { deletedAt: IsNull() }, order: { id: 'ASC' } });
  if (existing.length === 0) {
    throw new Error(
      `[seed-year] ${DB_NAME} has no fillials — create the tenant's branches first, then re-run.`,
    );
  }

  await resetBusiness(ds);
  console.log(`[seed-year] business data reset (auth + fillials/settings/columns preserved)`);
  console.log(`[seed-year] ${existing.length} fillials × ${DAYS} days + today (partial) × ${SHIFTS_PER_DAY} shifts/day`);

  const rng = new Rng(SEED);
  const t0 = Date.now();

  // ===== Reuse the tenant's existing super-admin + Operator role (don't create auth) =====
  const roleRepo = ds.getRepository(Role);
  const userRepo = ds.getRepository(User);

  const superRoles = await roleRepo.find({ where: { isSuperAdmin: true, deletedAt: IsNull() } });
  let adminUser =
    superRoles.length
      ? await userRepo.findOne({ where: { roleId: In(superRoles.map(r => r.id)), deletedAt: IsNull() } })
      : null;
  if (!adminUser) {
    // No bootstrapped admin yet → create a minimal one so we have an authorId.
    let superRole = superRoles[0];
    if (!superRole) {
      superRole = await roleRepo.save({ name: 'Super Admin', systemRole: 'admin', isSuperAdmin: true, permissions: ['*.*'], description: 'Full access' });
    }
    adminUser = await userRepo.save({
      username: 'admin', fullName: 'Administrator', passwordHash: await argon2.hash('Admin@12345'),
      roleId: superRole.id, status: 'active', language: 'uz', theme: 'light',
    });
    console.log(`[seed-year] no admin found — created default admin / Admin@12345`);
  } else {
    console.log(`[seed-year] reusing admin: ${adminUser.username}`);
  }

  // Operator role: reuse an existing non-super role, else create one.
  let opRole = await roleRepo.findOne({ where: { isSuperAdmin: false, deletedAt: IsNull() } });
  if (!opRole) {
    opRole = await roleRepo.save({
      name: 'Operator', systemRole: 'operator', isSuperAdmin: false,
      permissions: ['dashboard.read','sales.read','sales.write','shifts.read','shifts.write','attendance.read','attendance.write','clients.read','refuels.read','refuels.write','expenses.read','expenses.write','columns.read','tank.read','statistics.read'],
      description: 'Pump operator',
    });
  }
  const opHash = await argon2.hash('Operator@123');

  const today0 = new Date(); today0.setHours(0, 0, 0, 0);
  const nowTs = new Date(); // real wall-clock — today is seeded as a partial day up to here
  const startDate = new Date(today0); startDate.setDate(startDate.getDate() - DAYS);

  const totals = { sales: 0, refuels: 0, payments: 0, expenses: 0, shifts: 0, tank: 0, clients: 0, contracts: 0, attendance: 0, priceChanges: 0 };

  // Build the branch work-list from the tenant's existing fillials; price comes
  // from each branch's Settings row, or DEFAULT_PRICE if it has none yet.
  const branches: Branch[] = [];
  for (const f of existing) {
    const st = await ds.getRepository(Settings).findOne({ where: { fillialId: f.id } });
    const price = st && Number(st.pricePerLiter) > 0 ? Number(st.pricePerLiter) : DEFAULT_PRICE;
    branches.push({ id: f.id, name: f.name, code: f.code || `F${f.id}`, price });
  }

  // ===== Per-fillial seeding =====
  for (let fi = 0; fi < branches.length; fi++) {
    const def = branches[fi];
    const price = def.price;
    const fid = def.id;
    console.log(`\n[seed-year] === ${def.name} (id=${fid}) ===`);

    // Evolving retail price across the window, ending at the branch's current
    // price. Sales and shifts use the active price at their timestamp; each
    // change is recorded in price_history (built after shifts are inserted so
    // we can attach the shift/operator that was on duty).
    const priceSched = buildPriceSchedule(price, startDate, today0, rng);
    console.log(`[seed-year]   price schedule: ${priceSched.changes.length} change(s), final ${price} so'm/L`);

    // --- Operators for this fillial ---
    const operators: User[] = [];
    for (let n = 1; n <= 3; n++) {
      const u = await userRepo.save({
        username: `seedop_${def.code.toLowerCase()}_${n}`,
        fullName: `${rng.pick(FIRST)} ${rng.pick(LAST)}`,
        passwordHash: opHash, roleId: opRole.id, status: 'active',
        language: 'uz', theme: 'light', fillialId: fid,
      });
      operators.push(u);
    }

    // --- Fuel columns: reuse this fillial's existing columns, else create 4
    //     with globally-unique numbers (uq_column_number). ---
    const columns: FuelColumn[] = await ds.getRepository(FuelColumn).find({
      where: { fillialId: fid, deletedAt: IsNull() }, order: { number: 'ASC' },
    });
    if (columns.length === 0) {
      const maxNumRow = await ds.query('SELECT COALESCE(MAX(number),0) mx FROM fuel_columns');
      let num = Number(maxNumRow[0].mx);
      for (let i = 1; i <= 4; i++) {
        num++;
        columns.push(await ds.getRepository(FuelColumn).save({
          number: num, name: `Column ${i}`, comPort: `COM${num}`, baudRate: 9600,
          deviceAddress: i, active: true, connected: false, status: 'idle',
          liveLiters: 0, liveAmount: 0, fillialId: fid,
        }));
      }
    }
    // Pult 902 lifetime counter (cumulative liters dispensed) per column. Each
    // pump starts at a realistic non-zero baseline and only ever increases —
    // every sale bumps its column's counter and we stamp the post-fill total on
    // the sale (Sale.lifetimeCounterL). For a reused column we start at or above
    // its recorded high-water so the counter stays monotonic across reseeds.
    const counter = new Map<string, number>();
    for (const col of columns) {
      const prior = Math.max(Number(col.lastLifetimeSeen) || 0, Number(col.lastLifetimeCounterL) || 0);
      counter.set(col.id, prior > 0 ? prior : rng.int(80000, 400000));
    }
    let lastSoldAt: Date = startDate;

    // --- Clients + vehicles ---
    const clients: CorporateClient[] = [];
    for (let i = 0; i < CLIENTS_PER_FILLIAL; i++) {
      clients.push(await ds.getRepository(CorporateClient).save({
        name: `"${rng.pick(CO_PREFIX)} ${rng.pick(LAST)} ${rng.pick(CO_SUFFIX)}" ${def.code}#${i+1}`,
        inn: String(rng.int(100000000, 999999999)),
        phone: `+998 ${rng.int(90,99)} ${rng.int(100,999)}-${rng.int(10,99)}-${rng.int(10,99)}`,
        contactPerson: `${rng.pick(FIRST)} ${rng.pick(LAST)}`,
        address: `Tashkent, ${rng.pick(STREETS)} st. ${rng.int(1,250)}`,
        totalCharged: 0, totalPaid: 0, balanceDebt: 0, active: rng.bool(0.94), fillialId: fid,
      }));
    }
    const vehiclesByClient = new Map<string, ClientVehicle[]>();
    let plateSeq = fi * 10000 + 1;
    for (const c of clients) {
      const list: ClientVehicle[] = [];
      for (let j = 0; j < rng.int(1, 6); j++) {
        const letters = `${String.fromCharCode(65 + rng.int(0,25))}${String.fromCharCode(65 + rng.int(0,25))}`;
        const plate = `${rng.pick(REGIONS)}${rng.int(100,999)}${letters}${(plateSeq++).toString().padStart(4,'0')}`;
        list.push(await ds.getRepository(ClientVehicle).save({
          clientId: c.id, plate, model: rng.pick(MODELS),
          driverName: `${rng.pick(FIRST)} ${rng.pick(LAST)}`, fillialId: fid,
        }));
      }
      vehiclesByClient.set(c.id, list);
    }

    // --- Contracts ---
    const contractRows: Partial<Contract>[] = [];
    for (let i = 0; i < CLIENTS_PER_FILLIAL * 2; i++) {
      const c = clients[i % clients.length];
      const vf = new Date(today0); vf.setDate(vf.getDate() + rng.int(-DAYS - 60, 60));
      const vt = new Date(vf); vt.setDate(vt.getDate() + rng.int(180, 720));
      let status: 'draft'|'active'|'expired'|'terminated' = 'active';
      if (vt < today0) status = 'expired';
      else if (vf > today0) status = 'draft';
      if (rng.bool(0.04)) status = 'terminated';
      contractRows.push({
        number: `DOG-${def.code}-${vf.getFullYear()}-${String(i+1).padStart(4,'0')}`,
        clientId: c.id, clientName: c.name,
        validFrom: vf.toISOString().slice(0,10), validTo: vt.toISOString().slice(0,10), status,
        agreedPricePerLiter: rng.bool(0.4) ? rng.float(price - 300, price + 200, 0) : null,
        creditLimit: rng.float(5_000_000, 80_000_000, 0), terms: null, attachments: null,
        fillialId: fid,
      });
    }
    await insertBatched(ds.getRepository(Contract), contractRows);
    totals.contracts += contractRows.length;
    totals.clients += clients.length;

    // --- Tank: initial delivery + running weighted-avg cost ---
    // Cost tracks the retail price (× COST_RATIO) so the margin stays healthy
    // across the whole timeline, including the low-price early months.
    let tankBalance = 25000;
    const initialDate = new Date(startDate); initialDate.setDate(initialDate.getDate() - 3);
    let avgCost = +(priceSched.priceAt(initialDate) * COST_RATIO).toFixed(2);
    const ev0 = await ds.getRepository(TankEvent).save({
      type: 'delivery', liters: 25000, litersBefore: 0, litersAfter: 25000,
      costAmount: +(25000 * avgCost).toFixed(2),
      supplier: 'GazNeft LLC', documentNumber: `INV-${def.code}-INIT`,
      authorId: adminUser.id, authorName: adminUser.fullName, note: 'Initial delivery', fillialId: fid,
    });
    await ds.query(`UPDATE tank_events SET createdAt=?, updatedAt=? WHERE id=?`, [fmtDate(initialDate), fmtDate(initialDate), ev0.id]);
    totals.tank++;

    // --- Day loop: shifts → sales / expenses / attendance / deliveries ---
    const sales: Partial<Sale>[] = [];
    const expensesArr: Partial<Expense>[] = [];
    const attendances: Partial<AttendanceRecord>[] = [];
    const shiftPlan: { entity: Partial<Shift>; saleIdx: number[]; expIdx: number[]; attIdx: number[] }[] = [];
    const hoursPerShift = 24 / SHIFTS_PER_DAY;

    for (let dayOffset = 0; dayOffset <= DAYS; dayOffset++) {
      const day = new Date(startDate); day.setDate(day.getDate() + dayOffset);

      // Refill the tank in the early morning when it runs low.
      if (tankBalance < 8000) {
        const delLiters = rng.int(15000, 22000);
        const delRaw = new Date(day); delRaw.setHours(6, rng.int(0,59), 0, 0);
        const delDate = new Date(Math.min(delRaw.getTime(), nowTs.getTime())); // never future-date today's delivery
        // Per-litre wholesale cost = retail price at delivery time × COST_RATIO.
        const cost = Math.round(priceSched.priceAt(delDate) * COST_RATIO);
        const ev = await ds.getRepository(TankEvent).save({
          type: 'delivery', liters: delLiters, litersBefore: +tankBalance.toFixed(3), litersAfter: +(tankBalance + delLiters).toFixed(3),
          costAmount: +(delLiters * cost).toFixed(2),
          supplier: rng.pick(SUPPLIERS), documentNumber: `INV-${def.code}-${dayOffset}`,
          authorId: adminUser.id, authorName: adminUser.fullName, note: null, fillialId: fid,
        });
        await ds.query(`UPDATE tank_events SET createdAt=?, updatedAt=? WHERE id=?`, [fmtDate(delDate), fmtDate(delDate), ev.id]);
        avgCost = +(((tankBalance * avgCost) + (delLiters * cost)) / (tankBalance + delLiters)).toFixed(2);
        tankBalance += delLiters;
        totals.tank++;
      }

      for (let sIdx = 0; sIdx < SHIFTS_PER_DAY; sIdx++) {
        const openedAt = new Date(day); openedAt.setHours(sIdx * hoursPerShift, 0, 0, 0);
        // Partial "today": don't create shifts that haven't started yet.
        if (openedAt >= nowTs) continue;
        const closedAt = new Date(openedAt.getTime() + hoursPerShift * 3600 * 1000);
        const operator = operators[(dayOffset * SHIFTS_PER_DAY + sIdx) % operators.length];
        // A shift whose end is still in the future is the live/open one.
        const status: 'open' | 'closed' = closedAt < nowTs ? 'closed' : 'open';
        const tankAtOpen = tankBalance;
        const pultOpen: Record<string, number> = {};
        for (const col of columns) pultOpen[col.id] = +counter.get(col.id)!.toFixed(3);

        const saleIdx: number[] = [], expIdx: number[] = [], attIdx: number[] = [];
        // Cap sale/expense timestamps at the wall-clock so the live shift never
        // gets future-dated rows (past shifts: min == closedAt, unchanged).
        const durMs = Math.min(closedAt.getTime(), nowTs.getTime()) - openedAt.getTime();

        const saleCount = rng.int(12, 26);
        const shiftSales: Partial<Sale>[] = [];
        for (let s = 0; s < saleCount; s++) {
          if (tankBalance < 5) break;
          const soldAt = new Date(openedAt.getTime() + Math.floor(rng.next() * durMs));
          const liters = rng.float(5, 60, 3);
          const priceNow = priceSched.priceAt(soldAt);
          const amount = +(liters * priceNow).toFixed(2);
          const isCorp = rng.bool(0.30);
          const client = isCorp ? rng.pick(clients) : null;
          const vehs = client ? vehiclesByClient.get(client.id) ?? [] : [];
          const veh = vehs.length ? rng.pick(vehs) : null;
          const paymentMethod: PaymentMethod = isCorp
            ? rng.weighted([['debt', 6], ['transfer', 3], ['card', 1]] as [PaymentMethod, number][])
            : rng.weighted([['cash', 6], ['card', 3], ['transfer', 1]] as [PaymentMethod, number][]);
          const col = rng.pick(columns);
          shiftSales.push({
            columnId: col.id, columnNumber: col.number, shiftId: null,
            operatorId: operator.id, operatorName: operator.fullName,
            clientId: client?.id ?? null, clientName: client?.name ?? null, vehiclePlate: veh?.plate ?? null,
            paymentMethod, liters, amount, pricePerLiter: priceNow, costPerLiter: avgCost,
            soldAt, reason: 'target', fillialId: fid,
          });
          tankBalance -= liters;
        }
        // Stamp the 902 lifetime counter in CHRONOLOGICAL order, so each column's
        // cumulative reading only ever increases with time (a physical meter).
        shiftSales.sort((a, b) => a.soldAt!.getTime() - b.soldAt!.getTime());
        for (const sale of shiftSales) {
          const lifetime = +(counter.get(sale.columnId!)! + Number(sale.liters)).toFixed(3);
          counter.set(sale.columnId!, lifetime);
          sale.lifetimeCounterL = lifetime;
          if (sale.soldAt! > lastSoldAt) lastSoldAt = sale.soldAt!;
          saleIdx.push(sales.length);
          sales.push(sale);
        }
        const pultClose: Record<string, number> = {};
        for (const col of columns) pultClose[col.id] = +counter.get(col.id)!.toFixed(3);

        for (let e = 0, n = rng.int(0, 3); e < n; e++) {
          const cat = rng.pick(EXP_CATS);
          expIdx.push(expensesArr.length);
          expensesArr.push({
            shiftId: null, authorId: operator.id, authorName: operator.fullName,
            category: cat, title: rng.pick(EXP_TITLES[cat]),
            // Kept well under the per-shift gross margin so periods stay profitable
            // (the old 50K–2.5M range alone could exceed a shift's fuel margin).
            amount: rng.float(50_000, 450_000, 0),
            spentAt: new Date(openedAt.getTime() + Math.floor(rng.next() * durMs)), note: null, fillialId: fid,
          });
        }

        attIdx.push(attendances.length);
        attendances.push({
          userId: operator.id, userName: operator.fullName, shiftId: null, kind: 'check_in', at: openedAt,
          recordedById: operator.id, recordedByName: operator.fullName, note: null, fillialId: fid,
        });
        if (status === 'closed') {
          attIdx.push(attendances.length);
          attendances.push({
            userId: operator.id, userName: operator.fullName, shiftId: null, kind: 'check_out', at: closedAt,
            recordedById: operator.id, recordedByName: operator.fullName, note: null, fillialId: fid,
          });
        }

        const totalLiters = +saleIdx.reduce((a, i) => a + Number(sales[i].liters), 0).toFixed(3);
        const totalAmount = +saleIdx.reduce((a, i) => a + Number(sales[i].amount), 0).toFixed(2);
        const totalExpenses = +expIdx.reduce((a, i) => a + Number(expensesArr[i].amount), 0).toFixed(2);
        shiftPlan.push({
          entity: {
            openedById: operator.id, openedByName: operator.fullName, openedAt,
            closedById: status === 'closed' ? operator.id : null,
            closedByName: status === 'closed' ? operator.fullName : null,
            closedAt: status === 'closed' ? closedAt : null,
            status,
            tankLitersAtOpen: tankAtOpen,
            tankLitersAtClose: status === 'closed' ? +(tankAtOpen - totalLiters).toFixed(3) : 0,
            pricePerLiterAtOpen: priceSched.priceAt(openedAt),
            pricePerLiterAtClose: status === 'closed' ? priceSched.priceAt(closedAt) : 0,
            totalLiters, totalAmount, totalTransactions: saleIdx.length, totalExpenses,
            pultCountersAtOpen: pultOpen,
            pultCountersAtClose: status === 'closed' ? pultClose : null,
            fillialId: fid,
          },
          saleIdx, expIdx, attIdx,
        });
      }
    }

    // Insert shifts, then back-fill shiftId on their sales/expenses/attendance.
    const insertedShifts: Shift[] = [];
    for (let i = 0; i < shiftPlan.length; i += 50) {
      const saved = await ds.getRepository(Shift).save(shiftPlan.slice(i, i + 50).map(p => p.entity));
      insertedShifts.push(...(saved as Shift[]));
    }
    for (let i = 0; i < shiftPlan.length; i++) {
      const sid = insertedShifts[i].id;
      for (const k of shiftPlan[i].saleIdx) sales[k].shiftId = sid;
      for (const k of shiftPlan[i].expIdx) expensesArr[k].shiftId = sid;
      for (const k of shiftPlan[i].attIdx) attendances[k].shiftId = sid;
    }
    totals.shifts += insertedShifts.length;

    // Price-change audit trail. Each scheduled change is attributed to the admin
    // (price changes are an admin action) and tagged with the shift/operator that
    // happened to be on duty at that moment (null if no shift covered it). The
    // createdAt is back-dated to the change time (CreateDateColumn ignores the
    // provided value on insert, so we UPDATE it afterwards — same as tank_events).
    const priceHistoryRows: Partial<PriceHistory>[] = priceSched.changes.map((ch) => {
      const t = ch.at.getTime();
      const sh = insertedShifts.find((s) => {
        const o = new Date(s.openedAt).getTime();
        const c = s.closedAt ? new Date(s.closedAt).getTime() : Date.now();
        return t >= o && t <= c;
      });
      return {
        oldPrice: ch.oldPrice, newPrice: ch.newPrice,
        changedById: adminUser.id, changedByName: adminUser.fullName,
        shiftId: sh?.id ?? null,
        operatorId: sh ? sh.currentOperatorId ?? sh.openedById : null,
        operatorName: sh ? sh.currentOperatorName ?? sh.openedByName : null,
        source: rng.bool(0.8) ? 'price-card' : 'settings',
        fillialId: fid,
      };
    });
    if (priceHistoryRows.length) {
      const savedPh = (await ds.getRepository(PriceHistory).save(priceHistoryRows)) as PriceHistory[];
      for (let i = 0; i < savedPh.length; i++) {
        const at = fmtDate(priceSched.changes[i].at);
        await ds.query(`UPDATE price_history SET createdAt=?, updatedAt=? WHERE id=?`, [at, at, savedPh[i].id]);
      }
      totals.priceChanges += savedPh.length;
    }

    await insertBatched(ds.getRepository(Sale), sales);
    await insertBatched(ds.getRepository(Expense), expensesArr);
    await insertBatched(ds.getRepository(AttendanceRecord), attendances);
    totals.sales += sales.length;
    totals.expenses += expensesArr.length;
    totals.attendance += attendances.length;

    // Persist each column's final 902 lifetime counter (its last wire reading).
    // The final value is the max ever, so it's also the anti-tamper high-water.
    for (const col of columns) {
      const final = +counter.get(col.id)!.toFixed(3);
      await ds.getRepository(FuelColumn).update(col.id, {
        lastLifetimeCounterL: final, lastLifetimeCounterAt: lastSoldAt,
        lastLifetimeSeen: final, lastLifetimeSeenAt: lastSoldAt,
      });
    }

    // Paired corporate refuels (mirrors RefuelsService.createFromSale).
    const corpSales = await ds.getRepository(Sale).find({
      where: { fillialId: fid, clientId: Not(IsNull()) },
      select: ['id','clientId','clientName','vehiclePlate','liters','amount','pricePerLiter','paymentMethod','soldAt','operatorId','operatorName'],
    });
    const refuelRows: Partial<ClientRefuel>[] = corpSales.map(s => ({
      saleId: s.id, clientId: s.clientId!, clientName: s.clientName ?? 'unknown', vehiclePlate: s.vehiclePlate,
      filledAt: s.soldAt, liters: Number(s.liters), amount: Number(s.amount), pricePerLiter: Number(s.pricePerLiter),
      paymentStatus: s.paymentMethod === 'debt' ? 'debt' : 'paid',
      recordedById: s.operatorId ?? '0', recordedByName: s.operatorName ?? 'pump', note: null, fillialId: fid,
    }));
    await insertBatched(ds.getRepository(ClientRefuel), refuelRows);
    totals.refuels += refuelRows.length;

    // Client payments (manual settlements).
    const payRows: Partial<ClientPayment>[] = [];
    for (const c of clients) {
      for (let i = 0, n = rng.int(2, 6); i < n; i++) {
        const paidAt = new Date(startDate); paidAt.setDate(paidAt.getDate() + rng.int(0, DAYS));
        paidAt.setHours(rng.int(9,17), rng.int(0,59), 0, 0);
        payRows.push({
          clientId: c.id, amount: rng.float(500_000, 5_000_000, 0),
          method: rng.weighted([['transfer', 6], ['cash', 3], ['card', 1]] as [('cash'|'card'|'transfer'), number][]),
          paidAt, recordedById: adminUser.id, recordedByName: adminUser.fullName, note: null, fillialId: fid,
        });
      }
    }
    await insertBatched(ds.getRepository(ClientPayment), payRows);
    totals.payments += payRows.length;

    // Per-fillial Settings row (price, avg cost, final tank level).
    const finalTankRow = await ds.query(
      `SELECT (SELECT COALESCE(SUM(liters),0) FROM tank_events WHERE fillialId=? AND deletedAt IS NULL)
            - (SELECT COALESCE(SUM(liters),0) FROM sales WHERE fillialId=? AND deletedAt IS NULL) AS bal`,
      [fid, fid],
    );
    const finalTank = +Number(finalTankRow[0].bal).toFixed(3);
    // Upsert: keep an existing per-fillial Settings row (unique on fillialId)
    // and just refresh price / avg cost / tank level on it.
    const existingSt = await ds.getRepository(Settings).findOne({ where: { fillialId: fid } });
    await ds.getRepository(Settings).save({
      ...(existingSt ? { id: existingSt.id } : {}),
      fillialId: fid, companyName: def.name, currency: 'UZS',
      pricePerLiter: price, avgCostPerLiter: avgCost,
      tankLiters: finalTank, tankCapacityLiters: 30000,
      minFillAmount: 0, minFillLiters: 0, defaultLanguage: 'uz', defaultTheme: 'light',
      shiftSchedule: null, shiftAutoRotate: false,
    });

    console.log(`[seed-year]   ${sales.length} sales · ${refuelRows.length} refuels · ${insertedShifts.length} shifts · ${priceSched.changes.length} price changes · tank=${finalTank.toFixed(0)} L`);
  }

  // ===== Recompute client balances (each client belongs to exactly one fillial) =====
  await ds.query(`
    UPDATE corporate_clients c SET
      totalCharged = COALESCE((SELECT SUM(r.amount) FROM client_refuels r WHERE r.clientId=c.id AND r.deletedAt IS NULL),0),
      totalPaid    = COALESCE((SELECT SUM(p.amount) FROM client_payments p WHERE p.clientId=c.id AND p.deletedAt IS NULL),0)
  `);
  await ds.query(`UPDATE corporate_clients SET balanceDebt = totalCharged - totalPaid`);

  // Point the terminal's default branch at the first fillial.
  const first = await ds.getRepository(Fillial).findOne({ where: {}, order: { id: 'ASC' } });
  if (first) await ds.getRepository(TerminalState).save({ id: 1, currentFillialId: first.id });

  console.log(`\n[seed-year] DONE in ${((Date.now()-t0)/1000).toFixed(1)}s`);
  console.log(`[seed-year] TOTALS:`, Object.fromEntries(Object.entries(totals).map(([k,v]) => [k, v.toLocaleString()])));
  await ds.destroy();
}

main().catch((err) => { console.error('[seed-year] FAILED:', err); process.exit(1); });
