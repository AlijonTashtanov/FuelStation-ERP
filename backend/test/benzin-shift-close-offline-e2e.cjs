// A shift closed while dispensers are off the line (a station, 2027-01-01: №3 and №4 had
// sold all day and the closed shift showed "—" for their close 902). A silent pump has no
// driver, so its close value must come from what is booked — and no sale may be made of it.
// "Switched off" here = the nozzle is moved to DART address 9+, where no fake pump answers.
// Boot as in benzin-realtech-e2e.cjs (DART_SIM=realtech, both decimals 3). THROWAWAY database only.
// Usage: node test/benzin-shift-close-offline-e2e.cjs http://127.0.0.1:3914
const base = process.argv[2] || 'http://127.0.0.1:3914';
const PORT = '/dev/dartsim1';
let cookie = '';
let failed = 0;
let passed = 0;
const check = (name, ok, detail = '') => {
  if (ok) passed++;
  else failed++;
  console.log(ok ? `  OK   ${name}` : `  FAIL ${name} ${detail}`);
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const near = (a, b) => a != null && b != null && Math.abs(Number(a) - Number(b)) <= 0.0015;
async function api(method, path, body) {
  const res = await fetch(`${base}/api${path}`, { method, headers: { 'content-type': 'application/json', cookie }, body: body && JSON.stringify(body) });
  if (path === '/auth/login') cookie = res.headers.getSetCookie().map((c) => c.split(';')[0]).join('; ');
  return { status: res.status, body: await res.json().catch(() => null) };
}
async function waitFor(fn, ms = 40000) {
  for (const t0 = Date.now(); Date.now() - t0 < ms; await sleep(500)) {
    const v = await Promise.resolve(fn()).catch(() => null);
    if (v) return v;
  }
  return null;
}
const columns = async () => (await api('GET', '/columns')).body ?? [];
const sales = async () => (await api('GET', '/sales?limit=100')).body?.items ?? [];
const rows = async (id) => Object.fromEntries(((await api('GET', `/shifts/${id}/reconcile-preview`)).body?.perColumn ?? []).map((c) => [c.columnNumber, c]));
const notes = async (id) => ((await api('GET', `/shifts/${id}/comments`)).body ?? []).map((c) => c.body).filter((b) => b.includes('902'));

async function main() {
  await waitFor(async () => (await fetch(`${base}/api/auth/tenant`)).status < 500, 60000);
  await api('POST', '/auth/login', { username: 'admin-azs-1', password: 'Admin@12345' });
  const fuel = (await api('POST', '/fuel/types', { code: 'AI-92', name: 'AI-92', color: '#16a34a', pricePerLiter: 13000, sortOrder: 1 })).body;
  const tank = (await api('POST', '/fuel/tanks', { number: 1, name: 'T1', fuelTypeId: String(fuel.id), capacityLiters: 20000 })).body;
  for (const n of [1, 2, 3]) {
    await api('POST', '/columns', { number: n, name: `K${n}`, comPort: PORT, protocol: 'dart', deviceAddress: n, active: true, fuelTypeId: String(fuel.id), tankId: String(tank.id) });
  }
  const cols = await waitFor(async () => { const c = await columns(); return c.length === 3 && c.every((x) => x.connected) ? c : null; });
  check('three nozzles connected', !!cols);
  const id = Object.fromEntries(cols.map((c) => [c.number, c.id]));
  // The PATCH itself answers 500 when nothing answers at the new address — it is saved all the same.
  const address = async (n, a) => {
    await api('PATCH', `/columns/${id[n]}`, { deviceAddress: a });
    return !!(await waitFor(async () => {
      const c = (await columns()).find((x) => x.id === id[n]);
      return c && Number(c.deviceAddress) === a && !!c.connected === a < 9;
    }, 30000));
  };

  const live = {};
  for (const n of [1, 2, 3]) live[n] = await waitFor(async () => (await api('GET', `/columns/${id[n]}/counter`)).body?.lifetimeLiters);
  const s1 = (await api('POST', '/shifts/open')).body;
  const o = await rows(s1.id);
  check('the shift opens on every nozzle', [1, 2, 3].every((n) => o[n]?.open902 > 0), JSON.stringify(o));

  const order = await api('POST', `/columns/${id[1]}/start-fill`, { litersTarget: 3, paymentMethod: 'cash' });
  const sale = await waitFor(async () => (await sales()).find((x) => x.columnNumber === 1), 30000);
  check('nozzle 1 sells 3 L', near(sale?.liters, 3), JSON.stringify([order.status, order.body, sale]));
  await waitFor(async () => (await api('GET', `/shifts/${s1.id}/close-precheck`)).body?.ok);

  check('nozzle 1 (sold) and nozzle 3 (did not) go off the line', (await address(1, 9)) && (await address(3, 10)));
  const before = (await sales()).length;
  const closed = await api('POST', `/shifts/${s1.id}/close`);
  const e = await rows(s1.id);
  check('closes; nozzle 1 ends at open + what it sold', closed.status < 300 && near(e[1]?.current902, o[1].open902 + 3) && near(e[1]?.diff, 0), JSON.stringify([closed.status, e[1]]));
  check('the nozzle on the line is read from the pump', near(e[2]?.current902, live[2]) && near(e[2]?.dispensed, 0), JSON.stringify(e[2]));
  check('a nozzle that sold nothing ends where it opened', near(e[3]?.current902, o[3].open902), JSON.stringify(e[3]));
  check('no sale was made of it', (await sales()).length === before);
  const c1 = await notes(s1.id);
  check('the shift says which values were not read', c1.length === 1 && c1[0].includes('№1, №3:') && !c1[0].includes('№2'), JSON.stringify(c1));

  check('both come back', (await address(1, 1)) && (await address(3, 3)));
  const s2 = (await api('POST', '/shifts/open')).body;
  const o2 = await rows(s2.id);
  check('the next shift starts where this one ended', [1, 2, 3].every((n) => near(o2[n]?.open902, e[n]?.current902) && near(o2[n]?.diff, 0)), JSON.stringify(o2));

  check('the whole station goes off the line', (await address(1, 9)) && (await address(2, 10)) && (await address(3, 11)));
  await api('POST', `/shifts/${s2.id}/close`);
  const e2 = await rows(s2.id);
  check('closed with no pump at all: every value is there', [1, 2, 3].every((n) => near(e2[n]?.current902, o2[n].open902)) && (await sales()).length === before, JSON.stringify(e2));

  check('all come back', (await address(1, 1)) && (await address(2, 2)) && (await address(3, 3)));
  // The address is corrected while the station still tries the silent one: the old attempt
  // fails ~4 s later and must not take the new connection (or the shared line) with it.
  const stale = api('PATCH', `/columns/${id[2]}`, { deviceAddress: 10 });
  await sleep(1500);
  await api('PATCH', `/columns/${id[2]}`, { deviceAddress: 2 });
  await stale;
  await sleep(1500);
  const counters = await Promise.all([1, 2, 3].map(async (n) => (await api('GET', `/columns/${id[n]}/counter`)).body?.lifetimeLiters));
  check('an address corrected mid-search: every nozzle stays connected', (await columns()).every((c) => c.connected) && counters.every((v) => v > 0), JSON.stringify(counters));

  const s3 = (await api('POST', '/shifts/open')).body;
  await api('POST', `/shifts/${s3.id}/close`);
  check('a close with every pump read leaves no note', (await notes(s3.id)).length === 0);
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
}
main().catch((e) => { console.error('ERR', e); process.exit(1); });
