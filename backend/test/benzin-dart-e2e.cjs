// End-to-end check of the Wayne DART path through the REAL backend: six
// nozzles of one dispenser on ONE (simulated) RS-485 port — column setup,
// shared-port rules, an ERP order, simultaneous fills, the sale rows and the
// per-nozzle totalizer. Uses the built-in fake line (DART_SIM=on, port
// /dev/dartsim1), so it proves the wiring of the software, NOT that a real
// dispenser frames its bytes this way. It creates data: THROWAWAY database only.
//   Boot (from backend/, after `npx nest build`):
//   PORT=3912 DB_DRIVER=sqlcipher DB_FILE=<tmp>/dart.db DB_DATABASE=dartbench
//   CONFIG_ENC_KEY=<32+ chars> MULTI_TENANT=false SYNC_ROLE=off DART_SIM=on
//   DART_VOLUME_DECIMALS=2 DART_TOTAL_DECIMALS=2   (book pumps count centilitres)
//   JWT_ACCESS_SECRET=<32+> JWT_REFRESH_SECRET=<32+>
//   BOOTSTRAP_ADMIN_PASSWORD=Admin@12345 node dist/main.js
// Usage: node test/benzin-dart-e2e.cjs http://127.0.0.1:3912
const base = process.argv[2] || 'http://127.0.0.1:3912';
const PORT = '/dev/dartsim1';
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
const columns = async () => {
  const r = (await api('GET', '/columns')).body;
  return Array.isArray(r) ? r : r?.items ?? [];
};

(async () => {
  const up = await waitFor(async () => {
    try { return (await fetch(`${base}/api/auth/tenant`)).status < 500; } catch { return false; }
  }, 60000, 1000);
  check('backend is up', !!up);
  if (!up) process.exit(1);
  const login = await api('POST', '/auth/login', { username: 'admin-azs-1', password: 'Admin@12345' });
  check('login', login.status < 300, JSON.stringify(login.body).slice(0, 150));
  if (login.status >= 300) process.exit(1);

  // Three products, three tanks — like the dispenser's 95 / 92 / DT pairs.
  const fuels = [];
  const tanks = [];
  const spec = [['AI-92', 11500, '#16a34a'], ['AI-95', 13200, '#dc2626'], ['DT', 12800, '#ca8a04']];
  for (let i = 0; i < spec.length; i++) {
    const [code, price, color] = spec[i];
    const f = await api('POST', '/fuel/types', { code, name: code, color, pricePerLiter: price, sortOrder: i + 1 });
    const t = await api('POST', '/fuel/tanks', { number: i + 1, name: `Rezervuar ${i + 1}`, fuelTypeId: String(f.body.id), capacityLiters: 20000 });
    await api('POST', '/tank/events', { type: 'delivery', tankId: String(t.body.id), liters: 10000, costAmount: 100000000 });
    fuels.push(f.body);
    tanks.push(t.body);
  }
  check('3 products + 3 tanks ready', fuels.every((f) => f?.id) && tanks.every((t) => t?.id));

  // Six nozzles on ONE port: side A = addresses 1..3, side B = 4..6.
  const cols = [];
  for (let n = 1; n <= 6; n++) {
    const k = (n - 1) % 3;
    const r = await api('POST', '/columns', {
      number: n, name: `K1 / ${spec[k][0]} / ${n <= 3 ? 'A' : 'B'}`, comPort: PORT, protocol: 'dart', deviceAddress: n,
      dispenserNumber: 1, nozzleNumber: n, fuelTypeId: String(fuels[k].id), tankId: String(tanks[k].id),
    });
    cols.push(r.body);
    if (r.status !== 201) console.log('   create nozzle', n, r.status, JSON.stringify(r.body));
  }
  check('six nozzles saved on the same port', cols.every((c) => c?.id && c.protocol === 'dart' && c.comPort === PORT));
  const dupAddr = await api('POST', '/columns', { number: 7, name: 'dup', comPort: PORT, protocol: 'dart', deviceAddress: 3 });
  check('a second nozzle on a used address is refused', dupAddr.status === 400 && /dart_address_in_use/.test(JSON.stringify(dupAddr.body)), JSON.stringify(dupAddr.body));
  const mixed = await api('POST', '/columns', { number: 8, name: 'mixed', comPort: PORT });
  check('a non-DART row cannot share the port', mixed.status === 400 && /com_port_in_use/.test(JSON.stringify(mixed.body)), JSON.stringify(mixed.body));
  const range = await api('POST', '/columns', { number: 9, name: 'range', comPort: PORT, protocol: 'dart', deviceAddress: 40 });
  check('a DART address above 32 is refused', range.status === 400, JSON.stringify(range.body));

  for (const c of cols) await api('PATCH', `/columns/${c.id}`, { active: true }); // opens the drivers
  const connected = await waitFor(async () => {
    const list = await columns();
    return list.filter((c) => c.connected).length === 6 ? list : null;
  }, 40000, 1000);
  check('all six nozzles connected through one port', !!connected, connected ? '' : JSON.stringify((await columns()).map((c) => [c.number, c.connected])));

  const tc = await api('POST', '/columns/test-connection', { comPort: PORT, protocol: 'dart', deviceAddress: 5 });
  check('connection test names one address on the shared port', tc.status === 201 && tc.body?.responded === true, JSON.stringify(tc.body));
  const tcGhost = await api('POST', '/columns/test-connection', { comPort: PORT, protocol: 'dart', deviceAddress: 20 });
  check('…and reports a silent address as not responding', tcGhost.body?.responded === false, JSON.stringify(tcGhost.body));

  const shift = await api('POST', '/shifts/open');
  check('open shift', shift.status === 201, JSON.stringify(shift.body).slice(0, 150));

  // One order: the fake pump lifts the nozzle, fills to the preset, hangs up.
  async function fill(col, liters) {
    const st = await api('POST', `/columns/${col.id}/start-fill`, { litersTarget: liters, paymentMethod: 'cash' });
    if (st.status >= 300) return { err: `start ${st.status} ${JSON.stringify(st.body)}` };
    const done = await waitFor(async () => {
      const c = (await columns()).find((x) => String(x.id) === String(col.id));
      return c && Number(c.liveLiters) >= liters - 0.001 && c.status !== 'filling' ? c : null;
    }, 40000, 400);
    if (!done) return { err: `fill did not finish: ${JSON.stringify((await columns()).find((x) => String(x.id) === String(col.id)))}` };
    await sleep(900); // let the fake customer hang the nozzle up
    const sb = await api('POST', `/columns/${col.id}/sbros`, { paymentMethod: 'cash' });
    if (sb.status >= 300) return { err: `sbros ${sb.status} ${JSON.stringify(sb.body)}` };
    return { ok: true };
  }
  const salesOf = async (n) => (await api('GET', '/sales?limit=50')).body?.items?.filter((s) => s.columnNumber === n) ?? [];

  const f3 = await fill(cols[2], 4);
  check('ERP order: 4 L on nozzle 3 (DT)', !!f3.ok, f3.err);
  const s3 = await waitFor(async () => { const s = await salesOf(3); return s.length ? s : null; }, 15000, 500);
  check('sale booked: 4 L × 12800 = 51200, DT, tank 3',
    s3 && Number(s3[0].liters) === 4 && Number(s3[0].amount) === 51200 && s3[0].fuelCode === 'DT' && String(s3[0].tankId) === String(tanks[2].id),
    JSON.stringify(s3?.[0]));
  check('the nozzle totalizer was read into the sale (902 = 4)', s3 && Number(s3[0].lifetimeCounterL) === 4, JSON.stringify(s3?.[0]?.lifetimeCounterL));

  // Both sides of the dispenser at once: nozzle 1 (side A) and nozzle 5 (side B).
  const [f1, f5] = await Promise.all([fill(cols[0], 3), fill(cols[4], 2)]);
  check('two fills at once on the shared port', !!f1.ok && !!f5.ok, [f1.err, f5.err].filter(Boolean).join(' | '));
  const s1 = await waitFor(async () => { const s = await salesOf(1); return s.length ? s : null; }, 15000, 500);
  const s5 = await waitFor(async () => { const s = await salesOf(5); return s.length ? s : null; }, 15000, 500);
  check('no cross-talk: nozzle 1 = 3 L AI-92, nozzle 5 = 2 L AI-95',
    s1 && s5 && Number(s1[0].liters) === 3 && s1[0].fuelCode === 'AI-92' && Number(s1[0].amount) === 34500 &&
      Number(s5[0].liters) === 2 && s5[0].fuelCode === 'AI-95' && Number(s5[0].amount) === 26400,
    JSON.stringify([s1?.[0], s5?.[0]]));
  const all = (await api('GET', '/sales?limit=50')).body?.items ?? [];
  check('exactly three sales in total', all.length === 3, `count=${all.length}`);

  const tk = (await api('GET', '/fuel/tanks')).body;
  const lvl = (n) => tk.find((t) => t.number === n)?.liters;
  check('each tank dropped by its own nozzles only (9997 / 9998 / 9996)', lvl(1) === 9997 && lvl(2) === 9998 && lvl(3) === 9996, JSON.stringify([lvl(1), lvl(2), lvl(3)]));

  // A product price goes to both of its nozzles (one per side) and nowhere else.
  const price = await api('POST', `/fuel/types/${fuels[0].id}/price`, { pricePerLiter: 11900 });
  check('AI-92 price pushed to its 2 nozzles, both accepted',
    price.status === 201 && price.body?.hardware?.length === 2 && price.body.hardware.every((h) => h.ok), JSON.stringify(price.body?.hardware));
  const f4 = await fill(cols[3], 1);
  const s4 = await waitFor(async () => { const s = await salesOf(4); return s.length ? s : null; }, 15000, 500);
  check('next AI-92 fill on the other side uses the new price', !!f4.ok && s4 && Number(s4[0].pricePerLiter) === 11900 && Number(s4[0].amount) === 11900, JSON.stringify([f4.err, s4?.[0]]));

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error('E2E crashed:', e); process.exit(1); });
