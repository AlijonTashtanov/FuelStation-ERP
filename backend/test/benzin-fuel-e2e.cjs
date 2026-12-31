// End-to-end check of the Benzin multi-fuel slice against a RUNNING backend:
// fuel types → tanks → deliveries → nozzles → simulated fills → sales → price
// change → stock-take / storno. It creates data, so point it only at a
// THROWAWAY database. Boot one from backend/ after `npx nest build`, e.g.
//   PORT=3911 DB_DRIVER=sqlcipher DB_FILE=<tmp>/e2e.db DB_DATABASE=bztest_azs_erp
//   CONFIG_ENC_KEY=<32+ random chars> MULTI_TENANT=false SYNC_ROLE=off
//   SIMULATED_TENANTS=bztest SIMULATED_FILL_LPS=20 JWT_ACCESS_SECRET=<32+>
//   JWT_REFRESH_SECRET=<32+> BOOTSTRAP_ADMIN_PASSWORD=Admin@12345 node dist/main.js
// (SIMULATED_TENANTS + a *_azs_erp DB name give the nozzles virtual pumps.)
// Usage: node test/benzin-fuel-e2e.cjs http://127.0.0.1:3911
const base = process.argv[2] || 'http://127.0.0.1:3911';
const jar = new Map();
let passed = 0;
let failed = 0;
const check = (name, cond, detail = '') => {
  if (cond) { passed++; console.log(`  OK   ${name}`); }
  else { failed++; console.log(`  FAIL ${name} ${detail}`); }
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function api(method, path, body) {
  const headers = { 'content-type': 'application/json' };
  if (jar.size) headers.cookie = [...jar].map(([k, v]) => `${k}=${v}`).join('; ');
  const res = await fetch(`${base}/api${path}`, { method, headers, body: body ? JSON.stringify(body) : undefined });
  for (const c of res.headers.getSetCookie?.() ?? []) {
    const [kv] = c.split(';');
    const i = kv.indexOf('=');
    jar.set(kv.slice(0, i), kv.slice(i + 1));
  }
  const text = await res.text();
  let json;
  try { json = text ? JSON.parse(text) : null; } catch { json = text; }
  return { status: res.status, body: json };
}

async function waitFor(fn, timeoutMs = 20000, stepMs = 300) {
  const t0 = Date.now();
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() - t0 > timeoutMs) return null;
    await sleep(stepMs);
  }
}

(async () => {
  // boot
  const up = await waitFor(async () => {
    try { return (await fetch(`${base}/api/auth/tenant`)).status < 500; } catch { return false; }
  }, 60000, 1000);
  check('backend is up', !!up);
  if (!up) process.exit(1);

  // login (per-fillial bootstrap admin)
  let login = null;
  for (const u of ['admin-azs-1', 'admin']) {
    const r = await api('POST', '/auth/login', { username: u, password: 'Admin@12345' });
    if (r.status < 300) { login = r; console.log(`  (logged in as ${u})`); break; }
    console.log(`  (login ${u} → ${r.status} ${JSON.stringify(r.body).slice(0, 120)})`);
  }
  check('login', !!login);
  if (!login) process.exit(1);

  // fuel types
  const ai92 = await api('POST', '/fuel/types', { code: 'AI-92', name: 'Benzin AI-92', color: '#16a34a', pricePerLiter: 11500, litersPerKg: 1.33, sortOrder: 1 });
  const ai95 = await api('POST', '/fuel/types', { code: 'AI-95', name: 'Benzin AI-95', color: '#dc2626', pricePerLiter: 13200, sortOrder: 2 });
  check('create fuel type AI-92', ai92.status === 201 && ai92.body?.id != null, JSON.stringify(ai92.body));
  check('create fuel type AI-95', ai95.status === 201 && ai95.body?.id != null, JSON.stringify(ai95.body));
  const dup = await api('POST', '/fuel/types', { code: 'AI-92', name: 'dup' });
  check('duplicate fuel code refused', dup.status === 400, JSON.stringify(dup.body));
  const badCoef = await api('POST', '/fuel/types', { code: 'DT', name: 'Dizel', litersPerKg: 0.84 });
  check('a density (0.84) typed as "1 kg = ? L" is refused', badCoef.status === 400, JSON.stringify(badCoef.body));
  // Left empty → the standard value of the grade, never the LPG one (1.85).
  const standard = {};
  for (const code of ['AI-80', 'AI-98', 'DT', 'Дизель', 'Benzin', 'AI-92 Oddiy']) {
    const r = await api('POST', '/fuel/types', { code, name: code });
    standard[code] = Number(r.body?.litersPerKg);
    await api('DELETE', `/fuel/types/${r.body?.id}`);
  }
  check('no "1 kg = ? L" typed → the standard of the grade', JSON.stringify(standard) === JSON.stringify({ 'AI-80': 1.4, 'AI-98': 1.31, DT: 1.19, 'Дизель': 1.19, Benzin: 1.33, 'AI-92 Oddiy': 1.36 }), JSON.stringify(standard));
  const cleared = await api('PATCH', `/fuel/types/${ai92.body.id}`, { litersPerKg: null });
  const typed = await api('PATCH', `/fuel/types/${ai92.body.id}`, { litersPerKg: 1.34 });
  check('cleared → the standard again (AI-92: 1.36); a typed value wins (1.34)', Number(cleared.body?.litersPerKg) === 1.36 && Number(typed.body?.litersPerKg) === 1.34, JSON.stringify([cleared.body?.litersPerKg, typed.body?.litersPerKg]));
  await api('PATCH', `/fuel/types/${ai92.body.id}`, { sortOrder: 1 });
  const types = await api('GET', '/fuel/types');
  const kept = Number(types.body?.find?.((f) => f.code === 'AI-92')?.litersPerKg);
  check('…and an edit that does not mention it leaves it alone (1.34)', kept === 1.34, String(kept));
  check('list fuel types = 2', Array.isArray(types.body) && types.body.length === 2);

  // tanks
  const t92 = await api('POST', '/fuel/tanks', { number: 1, name: 'Rezervuar 1', fuelTypeId: String(ai92.body.id), capacityLiters: 20000 });
  const t95 = await api('POST', '/fuel/tanks', { number: 2, name: 'Rezervuar 2', fuelTypeId: String(ai95.body.id), capacityLiters: 15000 });
  check('create tank 1 (AI-92)', t92.status === 201 && t92.body?.fuelTypeSyncId, JSON.stringify(t92.body));
  check('create tank 2 (AI-95)', t95.status === 201, JSON.stringify(t95.body));

  // deliveries per tank
  const d92 = await api('POST', '/tank/events', { type: 'delivery', tankId: String(t92.body.id), liters: 10000, costAmount: 100000000, supplier: 'Test', documentNumber: 'N-1' });
  const d95 = await api('POST', '/tank/events', { type: 'delivery', tankId: String(t95.body.id), liters: 5000, costAmount: 60000000 });
  check('delivery into tank 1', d92.status === 201 && Number(d92.body?.litersAfter) === 10000 && d92.body?.fuelCode === 'AI-92', JSON.stringify(d92.body));
  check('delivery into tank 2', d95.status === 201 && Number(d95.body?.litersAfter) === 5000, JSON.stringify(d95.body));
  check('delivery into the AI-92 tank snapshots its own coefficient (1.34)', Number(d92.body?.litersPerKg) === 1.34, JSON.stringify(d92.body?.litersPerKg));
  check('…the AI-95 tank (none typed) the standard one (1.33)', Number(d95.body?.litersPerKg) === 1.33, JSON.stringify(d95.body?.litersPerKg));
  let tanks = (await api('GET', '/fuel/tanks')).body;
  const tank = (n) => tanks.find((t) => t.number === n);
  check('tank 1 level 10000, avg cost 10000', tank(1)?.liters === 10000 && tank(1)?.avgCostPerLiter === 10000, JSON.stringify(tank(1)));
  check('the tank list carries its product coefficient (1.34 / 1.33)', tank(1)?.litersPerKg === 1.34 && tank(2)?.litersPerKg === 1.33, JSON.stringify({ a: tank(1)?.litersPerKg, b: tank(2)?.litersPerKg }));
  check('tank 2 level 5000, avg cost 12000', tank(2)?.liters === 5000 && tank(2)?.avgCostPerLiter === 12000, JSON.stringify(tank(2)));
  const legacy = (await api('GET', '/tank')).body;
  check('legacy settings tank untouched (0)', Number(legacy?.tankLiters) === 0 && legacy?.tanks?.length === 2, JSON.stringify(legacy).slice(0, 200));

  // nozzles: dispenser 1 → nozzle 1 AI-92, nozzle 2 AI-95. A 902 baseline is set
  // on each: the simulated pump seeds its counter from it, and a shift only
  // takes a NON-ZERO counter as its open baseline (the shift reconcile and the
  // per-tank cross-check below need one).
  const mismatch = await api('POST', '/columns', { number: 9, name: 'bad', comPort: 'SIM4', fuelTypeId: String(ai95.body.id), tankId: String(t92.body.id) });
  check('nozzle with a tank of another product refused', mismatch.status === 400, JSON.stringify(mismatch.body));
  const n1 = await api('POST', '/columns', { number: 1, name: 'Kolonka 1 / AI-92', comPort: 'SIM1', dispenserNumber: 1, nozzleNumber: 1, lastLifetimeCounterL: 1000, fuelTypeId: String(ai92.body.id), tankId: String(t92.body.id) });
  const n2 = await api('POST', '/columns', { number: 2, name: 'Kolonka 1 / AI-95', comPort: 'SIM2', dispenserNumber: 1, nozzleNumber: 2, lastLifetimeCounterL: 2000, fuelTypeId: String(ai95.body.id), tankId: String(t95.body.id) });
  check('create nozzle 1', n1.status === 201 && String(n1.body?.fuelTypeId) === String(ai92.body.id), JSON.stringify(n1.body).slice(0, 200));
  check('create nozzle 2', n2.status === 201, JSON.stringify(n2.body).slice(0, 200));
  // PATCH opens the driver (the bus sweep would also pick it up within 10 s)
  await api('PATCH', `/columns/${n1.body.id}`, { active: true });
  await api('PATCH', `/columns/${n2.body.id}`, { active: true });
  const connected = await waitFor(async () => {
    const cols = (await api('GET', '/columns')).body;
    const list = Array.isArray(cols) ? cols : cols?.items ?? [];
    return list.filter((c) => c.connected).length >= 2 ? list : null;
  }, 30000, 1000);
  check('both simulated nozzles connected', !!connected);
  const labelled = connected?.find((c) => c.number === 2);
  check('GET /columns labels a nozzle with its product and price',
    labelled?.fuelCode === 'AI-95' && Number(labelled?.pricePerLiter) === 13200 && labelled?.dispenserNumber === 1 && labelled?.nozzleNumber === 2,
    JSON.stringify({ f: labelled?.fuelCode, p: labelled?.pricePerLiter }));

  // shift
  const shift = await api('POST', '/shifts/open');
  check('open shift', shift.status === 201, JSON.stringify(shift.body).slice(0, 200));
  const snapTank = (list, n) => (list ?? []).find((t) => t.number === n);
  const snapPrice = (list, code) => (list ?? []).find((x) => x.fuelCode === code);
  check('shift open snapshots every tank (10000 AI-92, 5000 AI-95)',
    shift.body?.tanksAtOpen?.length === 2 &&
    snapTank(shift.body.tanksAtOpen, 1)?.liters === 10000 && snapTank(shift.body.tanksAtOpen, 1)?.fuelCode === 'AI-92' &&
    snapTank(shift.body.tanksAtOpen, 1)?.tankSyncId === t92.body.syncId &&
    snapTank(shift.body.tanksAtOpen, 2)?.liters === 5000,
    JSON.stringify(shift.body?.tanksAtOpen));
  check('shift open snapshots every product price (11500 / 13200)',
    snapPrice(shift.body?.pricesAtOpen, 'AI-92')?.pricePerLiter === 11500 && snapPrice(shift.body?.pricesAtOpen, 'AI-95')?.pricePerLiter === 13200,
    JSON.stringify(shift.body?.pricesAtOpen));

  // fill 10 L on nozzle 1 (AI-92 @ 11500) and 5 L on nozzle 2 (AI-95 @ 13200)
  async function fill(col, liters) {
    const st = await api('POST', `/columns/${col.id}/start-fill`, { litersTarget: liters, paymentMethod: 'cash' });
    if (st.status >= 300) return { err: `start ${st.status} ${JSON.stringify(st.body)}` };
    // wait until the dose is reached and the fill sits on the display
    const done = await waitFor(async () => {
      const cols = (await api('GET', '/columns')).body;
      const list = Array.isArray(cols) ? cols : cols?.items ?? [];
      const c = list.find((x) => String(x.id) === String(col.id));
      return c && Number(c.liveLiters) >= liters - 0.001 && c.status !== 'filling' ? c : null;
    }, 30000, 400);
    if (!done) return { err: 'fill did not finish' };
    const sb = await api('POST', `/columns/${col.id}/sbros`, { paymentMethod: 'cash' });
    if (sb.status >= 300) return { err: `sbros ${sb.status} ${JSON.stringify(sb.body)}` };
    return { ok: true };
  }
  const f1 = await fill(n1.body, 10);
  check('fill 10 L on nozzle 1', !!f1.ok, f1.err);
  const f2 = await fill(n2.body, 5);
  check('fill 5 L on nozzle 2', !!f2.ok, f2.err);

  const sales = await waitFor(async () => {
    const r = (await api('GET', '/sales?limit=10')).body;
    return r?.items?.length >= 2 ? r.items : null;
  }, 15000, 500);
  check('two sales recorded', !!sales, 'sales list short');
  if (sales) {
    const s92 = sales.find((s) => s.fuelCode === 'AI-92');
    const s95 = sales.find((s) => s.fuelCode === 'AI-95');
    check('AI-92 sale: 10 L × 11500 = 115000, cost 10000, tank 1',
      s92 && Number(s92.liters) === 10 && Number(s92.pricePerLiter) === 11500 && Number(s92.amount) === 115000 &&
      Number(s92.costPerLiter) === 10000 && String(s92.tankId) === String(t92.body.id), JSON.stringify(s92));
    check('the sale carries its tank + product syncIds (the cloud resolves its own ids from them)', s92 && s92.tankSyncId === t92.body.syncId && s92.fuelTypeSyncId === ai92.body.syncId, JSON.stringify({ t: s92?.tankSyncId, f: s92?.fuelTypeSyncId }));
    check('AI-95 sale: 5 L × 13200 = 66000, cost 12000, tank 2',
      s95 && Number(s95.liters) === 5 && Number(s95.pricePerLiter) === 13200 && Number(s95.amount) === 66000 &&
      Number(s95.costPerLiter) === 12000 && String(s95.tankId) === String(t95.body.id), JSON.stringify(s95));
  }
  tanks = (await api('GET', '/fuel/tanks')).body;
  check('tank 1 level 9990 after the sale', tank(1)?.liters === 9990, JSON.stringify(tank(1)));
  check('tank 2 level 4995 after the sale', tank(2)?.liters === 4995, JSON.stringify(tank(2)));

  // price change for ONE product
  const price = await api('POST', `/fuel/types/${ai92.body.id}/price`, { pricePerLiter: 11800 });
  check('set AI-92 price → pushed to exactly its 1 nozzle',
    price.status === 201 && Number(price.body?.fuelType?.pricePerLiter) === 11800 && price.body?.hardware?.length === 1,
    JSON.stringify(price.body).slice(0, 300));
  const f3 = await fill(n1.body, 2);
  check('fill 2 L on nozzle 1 at the new price', !!f3.ok, f3.err);
  const after = await waitFor(async () => {
    const r = (await api('GET', '/sales?limit=10')).body;
    return r?.items?.length >= 3 ? r.items : null;
  }, 15000, 500);
  const newest = after?.find((s) => Number(s.liters) === 2);
  check('new sale priced 11800 (AI-95 nozzle still 13200)', newest && Number(newest.pricePerLiter) === 11800 && Number(newest.amount) === 23600, JSON.stringify(newest));
  const hist = (await api('GET', '/settings/price-history')).body;
  check('price history carries the product code', hist?.items?.some((h) => h.fuelCode === 'AI-92' && Number(h.newPrice) === 11800), JSON.stringify(hist?.items?.[0]));

  // stock-take + storno on a specific tank
  const inv = await api('POST', '/tank/events', { type: 'inventory', tankId: String(t95.body.id), liters: 0, measuredLiters: 4990 });
  check('stock-take on tank 2 → delta −5', inv.status === 201 && Number(inv.body?.liters) === -5 && Number(inv.body?.litersAfter) === 4990, JSON.stringify(inv.body));
  const corr = await api('POST', `/tank/events/${d92.body.id}/correct`, { reason: 'test', correctLiters: 9000 });
  tanks = (await api('GET', '/fuel/tanks')).body;
  check('storno + re-entry lands on tank 1 only (9988 − 10000 + 9000 = 8988)', corr.status === 201 && tank(1)?.liters === 8988 && tank(2)?.liters === 4990, JSON.stringify({ c: corr.status, t1: tank(1)?.liters, t2: tank(2)?.liters }));

  // manual corporate refuel: taken from ONE tank, priced by that tank's product
  const client = await api('POST', '/clients', { name: 'Test MCHJ' });
  check('create corporate client', client.status === 201 && client.body?.id != null, JSON.stringify(client.body).slice(0, 200));
  const opts = await api('GET', '/refuels/tanks');
  check('refuel tank picker lists both tanks with product + price',
    opts.body?.length === 2 && opts.body.find((x) => x.number === 2)?.fuelCode === 'AI-95' && opts.body.find((x) => x.number === 2)?.pricePerLiter === 13200,
    JSON.stringify(opts.body));
  const noTank = await api('POST', '/refuels', { clientId: String(client.body.id), vehiclePlate: '01A123BC', liters: 20, paymentStatus: 'debt' });
  check('manual refuel without a tank refused', noTank.status === 400 && /refuel_tank_required/.test(JSON.stringify(noTank.body)), JSON.stringify(noTank.body));
  const refuel = await api('POST', '/refuels', { clientId: String(client.body.id), vehiclePlate: '01A123BC', liters: 20, paymentStatus: 'debt', tankId: String(t95.body.id) });
  check('manual refuel 20 L from tank 2 → AI-95 × 13200 = 264000',
    refuel.status === 201 && refuel.body?.fuelCode === 'AI-95' && Number(refuel.body?.pricePerLiter) === 13200 && Number(refuel.body?.amount) === 264000 &&
    String(refuel.body?.tankId) === String(t95.body.id), JSON.stringify(refuel.body));
  check('…and carries the tank syncId', refuel.body?.tankSyncId === t95.body.syncId, JSON.stringify(refuel.body?.tankSyncId));
  tanks = (await api('GET', '/fuel/tanks')).body;
  check('…deducted from tank 2 only (4990 − 20 = 4970; tank 1 still 8988)', tank(2)?.liters === 4970 && tank(1)?.liters === 8988, JSON.stringify({ t1: tank(1)?.liters, t2: tank(2)?.liters }));
  const legacyAfter = (await api('GET', '/tank')).body;
  check('…and the legacy settings tank is still untouched (0)', Number(legacyAfter?.tankLiters) === 0, JSON.stringify(legacyAfter?.tankLiters));

  // integrity guards
  const delType = await api('DELETE', `/fuel/types/${ai92.body.id}`);
  check('fuel type in use cannot be deleted', delType.status === 400, JSON.stringify(delType.body));
  const delTank = await api('DELETE', `/fuel/tanks/${t92.body.id}`);
  check('tank in use cannot be deleted', delTank.status === 400, JSON.stringify(delTank.body));

  // shift close: per-tank / per-product snapshots + the per-tank cross-check
  const preview = await api('GET', `/shifts/${shift.body.id}/reconcile-preview`);
  const pcol = (n) => preview.body?.perColumn?.find((c) => c.columnNumber === n);
  check('reconcile preview values each nozzle at its own product price',
    pcol(1)?.fuelCode === 'AI-92' && pcol(1)?.pricePerLiter === 11800 && pcol(1)?.dispensed === 12 &&
    pcol(2)?.fuelCode === 'AI-95' && pcol(2)?.pricePerLiter === 13200 && pcol(2)?.dispensed === 5,
    JSON.stringify(preview.body?.perColumn));
  const closed = await api('POST', `/shifts/${shift.body.id}/close`);
  check('close shift', closed.status === 201 && closed.body?.status === 'closed', JSON.stringify(closed.body).slice(0, 200));
  check('shift close snapshots every tank (8988 / 4970)',
    snapTank(closed.body?.tanksAtClose, 1)?.liters === 8988 && snapTank(closed.body?.tanksAtClose, 2)?.liters === 4970,
    JSON.stringify(closed.body?.tanksAtClose));
  check('shift close snapshots the changed price (AI-92 11800, AI-95 13200); the open one is kept',
    snapPrice(closed.body?.pricesAtClose, 'AI-92')?.pricePerLiter === 11800 && snapPrice(closed.body?.pricesAtClose, 'AI-95')?.pricePerLiter === 13200 &&
    snapPrice(closed.body?.pricesAtOpen, 'AI-92')?.pricePerLiter === 11500,
    JSON.stringify(closed.body?.pricesAtClose));
  // Tank 1 fell 1012 L with 12 L dispensed (storno −10000, re-entry +9000);
  // tank 2 fell 30 L with 5 L dispensed (stock-take −5, manual refuel −20). Both
  // balance once the tank movements are counted, so the cross-check must stay silent.
  const comments = await api('GET', `/shifts/${shift.body.id}/comments`);
  check('no tank-mismatch comment: movements booked during the shift are accounted per tank',
    Array.isArray(comments.body) && !comments.body.some((c) => /nomuvofiqligi/.test(c.body)),
    JSON.stringify(comments.body));
  const listed = (await api('GET', '/shifts?limit=5')).body?.items?.find((x) => String(x.id) === String(shift.body.id));
  check('the shifts list carries the snapshots', listed?.tanksAtClose?.length === 2 && listed?.pricesAtOpen?.length === 2, JSON.stringify(listed).slice(0, 200));

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error('E2E crashed:', e); process.exit(1); });
