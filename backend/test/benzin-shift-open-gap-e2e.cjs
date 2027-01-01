// Litres dispensed while the ERP was off, found at a shift opening (a station, 2027-01-01).
// They are booked as 'lost' into the shift that is open when they are found, so that
// shift must START at the last booked counter position: opened on the live counter it
// showed 57.30 L more sold than dispensed.
// Boot as in benzin-realtech-e2e.cjs (DART_SIM=realtech, both decimals 3). THROWAWAY database only.
// Usage: node test/benzin-shift-open-gap-e2e.cjs http://127.0.0.1:3913
const base = process.argv[2] || 'http://127.0.0.1:3913';
const PORT = '/dev/dartsim1';
const GAP = 19.61;
let cookie = '';
let failed = 0;
let passed = 0;
const check = (name, ok, detail = '') => {
  if (ok) passed++;
  else failed++;
  console.log(ok ? `  OK   ${name}` : `  FAIL ${name} ${detail}`);
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const near = (a, b) => a != null && Math.abs(Number(a) - Number(b)) <= 0.0015;
async function api(method, path, body) {
  const res = await fetch(`${base}/api${path}`, { method, headers: { 'content-type': 'application/json', cookie }, body: body && JSON.stringify(body) });
  if (path === '/auth/login') cookie = res.headers.getSetCookie().map((c) => c.split(';')[0]).join('; ');
  return { status: res.status, body: await res.json().catch(() => null) };
}
async function waitFor(fn, ms = 40000) {
  for (const t0 = Date.now(); Date.now() - t0 < ms; await sleep(700)) {
    const v = await Promise.resolve(fn()).catch(() => null);
    if (v) return v;
  }
  return null;
}
const columns = async () => (await api('GET', '/columns')).body ?? [];
const sales = async () => (await api('GET', '/sales?limit=100')).body?.items ?? [];

async function main() {
  await waitFor(async () => (await fetch(`${base}/api/auth/tenant`)).status < 500, 60000);
  await api('POST', '/auth/login', { username: 'admin-azs-1', password: 'Admin@12345' });
  const fuel = (await api('POST', '/fuel/types', { code: 'AI-92', name: 'AI-92', color: '#16a34a', pricePerLiter: 13000, sortOrder: 1 })).body;
  const tank = (await api('POST', '/fuel/tanks', { number: 1, name: 'T1', fuelTypeId: String(fuel.id), capacityLiters: 20000 })).body;
  for (const n of [1, 2]) {
    await api('POST', '/columns', { number: n, name: `K${n}`, comPort: PORT, protocol: 'dart', deviceAddress: n, active: true, fuelTypeId: String(fuel.id), tankId: String(tank.id) });
  }
  const cols = await waitFor(async () => { const c = await columns(); return c.length === 2 && c.every((x) => x.connected) ? c : null; });
  check('two nozzles connected', !!cols);
  const live = {};
  for (const c of cols) live[c.number] = await waitFor(async () => (await api('GET', `/columns/${c.id}/counter`)).body?.lifetimeLiters);

  // The last booked position is 19.61 L behind the pump on both nozzles.
  await api('POST', '/columns/save-baselines', { items: cols.map((c) => ({ columnId: c.id, value: +(live[c.number] - GAP).toFixed(3) })) });
  const shift = (await api('POST', '/shifts/open')).body;
  const preview = async () => (await api('GET', `/shifts/${shift.id}/reconcile-preview`)).body;
  const row = (p, n) => p?.perColumn?.find((c) => c.columnNumber === n);
  const p0 = await waitFor(async () => { const p = await preview(); return row(p, 1)?.diff != null && row(p, 2)?.diff != null ? p : null; });
  check('the shift starts at the last booked position, the unbooked litres show as «Farq»',
    near(row(p0, 1)?.open902, live[1] - GAP) && near(row(p0, 1)?.diff, GAP) && near(row(p0, 2)?.diff, GAP), JSON.stringify(p0));

  // A price ending in 77 makes the fake attendants lift the nozzles and take 5 L.
  await api('POST', `/fuel/types/${fuel.id}/price`, { pricePerLiter: 13077 });
  const booked = await waitFor(async () => { const s = await sales(); return s.filter((x) => x.columnNumber === 1).length >= 2 ? s : null; }, 60000);
  const one = (booked ?? []).filter((x) => x.columnNumber === 1);
  check('the first fill also books the litres found missing, once', one.length === 2 && one.some((x) => x.reason === 'lost' && near(x.liters, GAP)) && one.some((x) => near(x.liters, 5)), JSON.stringify(one.map((x) => [x.reason, x.liters])));
  const p1 = await waitFor(async () => { const p = await preview(); return row(p, 1)?.diff != null && near(row(p, 1).recorded, GAP + 5) ? p : null; });
  check('counter and sales agree (was: 19.61 L more sold than dispensed)', near(row(p1, 1)?.diff, 0) && near(row(p1, 1)?.dispensed, GAP + 5), JSON.stringify(row(p1, 1)));

  await waitFor(async () => (await api('GET', `/shifts/${shift.id}/close-precheck`)).body?.ok);
  const closed = await api('POST', `/shifts/${shift.id}/close`);
  const end = (await api('GET', `/shifts/${shift.id}/reconcile-preview`)).body;
  check('the closed shift agrees on every nozzle', closed.status < 300 && end?.perColumn?.length === 2 && end.perColumn.every((c) => near(c.diff, 0)), JSON.stringify([closed.status, end?.perColumn]));
  const before = (await sales()).length;
  const next = (await api('POST', '/shifts/open')).body;
  const pn = (await api('GET', `/shifts/${next.id}/reconcile-preview`)).body;
  check('the next shift starts where this one ended, nothing booked twice', pn?.perColumn?.every((c) => near(c.open902, end.perColumn.find((x) => x.columnId === c.columnId)?.current902) && near(c.diff, 0)) && (await sales()).length === before, JSON.stringify(pn?.perColumn));
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
}
main().catch((e) => { console.error('ERR', e); process.exit(1); });
