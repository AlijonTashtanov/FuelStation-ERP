// A row pointed at ANOTHER nozzle (Columns → address, «Boshqa pistolet»): its counter chain
// must start at the new nozzle's own 902. Before 1.0.2 the difference of the two counters
// was booked as 'lost' fuel, or the new counter was refused (a station, 2027-01-01).
// The fake pumps' totalizers stand 1 L apart: address n reads 855.348 + (n - 1).
// Boot as in benzin-realtech-e2e.cjs (DART_SIM=realtech, both decimals 3). THROWAWAY database only.
// Usage: node test/benzin-nozzle-change-e2e.cjs http://127.0.0.1:3915
const base = process.argv[2] || 'http://127.0.0.1:3915';
const PORT = '/dev/dartsim1';
const reads = (n) => 855.348 + (n - 1);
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
async function waitFor(fn, ms = 30000) {
  for (const t0 = Date.now(); Date.now() - t0 < ms; await sleep(400)) {
    const v = await Promise.resolve(fn()).catch(() => null);
    if (v) return v;
  }
  return null;
}
const columns = async () => (await api('GET', '/columns')).body ?? [];
const salesOf = async (n) => ((await api('GET', '/sales?limit=100')).body?.items ?? []).filter((x) => x.columnNumber === n);
const brief = (s) => JSON.stringify(s.map((x) => [x.reason, x.liters, x.lifetimeCounterL]));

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
  const id = Object.fromEntries(cols.map((c) => [c.number, c.id]));
  const shift = (await api('POST', '/shifts/open')).body;
  const row = async (n) => (await api('GET', `/shifts/${shift.id}/reconcile-preview`)).body?.perColumn?.find((c) => c.columnNumber === n);
  const fill = async (n, liters) => {
    const before = (await salesOf(n)).length;
    const r = await waitFor(async () => { const x = await api('POST', `/columns/${id[n]}/start-fill`, { litersTarget: liters, paymentMethod: 'cash' }); return x.status < 300 ? x : null; }, 15000);
    const ok = !!r && !!(await waitFor(async () => (await salesOf(n)).length > before));
    await waitFor(async () => (await api('GET', `/shifts/${shift.id}/close-precheck`)).body?.ok);
    await sleep(1500); // its booking is finished (the edit below is refused until then)
    return ok;
  };
  const point = (n, body) => api('PATCH', `/columns/${id[n]}`, body);

  check('nozzle 1 sells 3 L, nozzle 2 sells 1 L', (await fill(1, 3)) && (await fill(2, 1)));

  // ── Another nozzle, in the middle of a shift ──
  const p = await point(1, { deviceAddress: 8, otherNozzle: true });
  const r1 = await waitFor(async () => { const r = await row(1); return r?.diff != null ? r : null; });
  check('№1 → address 8, another nozzle: its 902 is taken, what was sold stays balanced',
    p.status === 200 && near(r1?.current902, reads(8)) && near(r1?.open902, reads(8) - 3) && near(r1?.diff, 0) && near(r1?.recorded, 3), JSON.stringify([p.status, r1]));
  await fill(1, 2);
  const s1 = await salesOf(1);
  check('its next sale carries the new counter and no litres are made up', s1.length === 2 && s1.every((x) => x.reason !== 'lost') && s1.some((x) => near(x.lifetimeCounterL, reads(8) + 2)), brief(s1));

  // ── To a counter that stands LOWER ──
  await point(1, { deviceAddress: 3, otherNozzle: true });
  const r2 = await waitFor(async () => { const r = await row(1); return r?.diff != null && near(r.current902, reads(3)) ? r : null; });
  await fill(1, 1);
  const s2 = await salesOf(1);
  check('…and to a lower counter', near(r2?.diff, 0) && s2.length === 3 && s2.every((x) => x.reason !== 'lost') && near((await row(1))?.diff, 0), brief(s2) + JSON.stringify(r2));

  // ── A nozzle that does not answer yet ──
  const silent = await point(1, { deviceAddress: 20, otherNozzle: true });
  check('a silent address is saved (not an error), the card says «not connected»', silent.status === 200 && (await columns()).find((c) => c.id === id[1])?.connected === false, JSON.stringify(silent));
  const r3 = await row(1);
  check('…its sales stay in the shift table meanwhile', near(r3?.recorded, 6) && r3?.diff == null, JSON.stringify(r3));
  await point(1, { deviceAddress: 5 });
  const r4 = await waitFor(async () => { const r = await row(1); return r?.diff != null ? r : null; });
  check('…and the counter is taken once it answers', near(r4?.current902, reads(5)) && near(r4?.diff, 0), JSON.stringify(r4));

  // ── The SAME nozzle at a new address: nothing is forgotten ──
  await point(2, { deviceAddress: 7 });
  const gap = reads(7) - (reads(2) + 1);
  const lost = await waitFor(async () => (await salesOf(2)).find((x) => x.reason === 'lost'));
  check('the same nozzle, new address: litres it pumped meanwhile are still found', near(lost?.liters, gap), brief(await salesOf(2)));

  const journal = ((await api('GET', '/columns/device-events')).body ?? []).filter((e) => e.columnNumber === 1);
  const first = journal.find((e) => e.detail?.includes('/ 1 →'));
  check('the journal says who, when, from which 902 to which', journal.length === 3 && near(first?.lifetimeBefore, reads(1) + 3) && near(first?.lifetimeAfter, reads(8)) && !!first?.resolvedByName && !journal.some((e) => e.type === 'counter_drop'), JSON.stringify(journal.map((e) => [e.type, e.detail])));

  await waitFor(async () => (await api('GET', `/shifts/${shift.id}/close-precheck`)).body?.ok);
  const closed = await api('POST', `/shifts/${shift.id}/close`);
  const [e1, e2] = [await row(1), await row(2)];
  check('the shift closes balanced on both', closed.status < 300 && near(e1?.diff, 0) && near(e2?.diff, 0) && (await salesOf(1)).every((x) => x.reason !== 'lost'), JSON.stringify([closed.status, e1, e2]));
  const notes = ((await api('GET', `/shifts/${shift.id}/comments`)).body ?? []).filter((c) => c.body.includes('pistolet'));
  check('…with a note for every change', notes.length === 3, JSON.stringify(notes.map((c) => c.body)));
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
}
main().catch((e) => { console.error('ERR', e); process.exit(1); });
