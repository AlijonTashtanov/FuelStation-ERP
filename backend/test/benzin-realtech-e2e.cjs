// End-to-end check of a station day on a Real-Tech dispenser through the REAL
// backend: two nozzles of one dispenser on one (simulated) RS-485 port, the
// pump behaving like the controller measured on 2026-12-28 (status answer stuck
// at 05, no DLE, one transaction per block, litres kept through RESET, volume
// and totalizer in millilitres, no nozzle events). Covers what an operator does
// in a shift: connect, price, open shift, ERP orders in litres and in so'm, a
// fill started at the pump, a price change, a reconnect, shift close and the
// next shift. Uses the built-in fake line, so it proves the SOFTWARE against
// what was measured, not the dispenser itself. THROWAWAY database only.
//   Boot (from backend/, after `npx nest build`):
//   PORT=3913 DB_DRIVER=sqlcipher DB_FILE=<tmp>/rt.db DB_DATABASE=rtbench
//   CONFIG_ENC_KEY=<32+ chars> MULTI_TENANT=false SYNC_ROLE=off
//   DART_SIM=realtech   (millilitres: the driver's default, as an installed station has it)
//   JWT_ACCESS_SECRET=<32+> JWT_REFRESH_SECRET=<32+>
//   BOOTSTRAP_ADMIN_PASSWORD=Admin@12345 node dist/main.js
// Usage: node test/benzin-realtech-e2e.cjs http://127.0.0.1:3913
const base = process.argv[2] || 'http://127.0.0.1:3913';
const PORT = '/dev/dartsim1';
// The fake pumps start with these totalizers (dart-sim-line.ts, realtech mode).
const TOTAL1 = 855.348;
const TOTAL2 = 856.348;
const jar = new Map();
let passed = 0;
let failed = 0;
const check = (name, cond, detail = '') => {
  if (cond) { passed++; console.log(`  OK   ${name}`); }
  else { failed++; console.log(`  FAIL ${name} ${detail}`); }
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const near = (a, b, eps = 0.0005) => Math.abs(Number(a) - Number(b)) <= eps;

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
const column = async (id) => (await columns()).find((x) => String(x.id) === String(id));
const sales = async () => (await api('GET', '/sales?limit=100')).body?.items ?? [];
const salesOf = async (n) => (await sales()).filter((s) => s.columnNumber === n);
const pumpPrice = async (n) => (await api('GET', '/columns/price-status')).body?.find?.((p) => p.columnNumber === n)?.pumpPrice;
const snapTank = (arr, number) => (arr ?? []).find((t) => t.number === number);
const snapPrice = (arr, code) => (arr ?? []).find((p) => p.fuelCode === code);

(async () => {
  const up = await waitFor(async () => {
    try { return (await fetch(`${base}/api/auth/tenant`)).status < 500; } catch { return false; }
  }, 60000, 1000);
  check('backend is up', !!up);
  if (!up) process.exit(1);
  let login = await api('POST', '/auth/login', { username: 'admin-azs-1', password: 'Admin@12345' });
  if (login.status >= 300) login = await api('POST', '/auth/login', { username: 'admin', password: 'Admin@12345' });
  check('login', login.status < 300, JSON.stringify(login.body).slice(0, 150));
  if (login.status >= 300) process.exit(1);

  // ── the station: two products, two tanks, one dispenser with two sides ──
  const ai92 = await api('POST', '/fuel/types', { code: 'AI-92', name: 'AI-92', color: '#16a34a', pricePerLiter: 12000, sortOrder: 1 });
  const ai95 = await api('POST', '/fuel/types', { code: 'AI-95', name: 'AI-95', color: '#dc2626', pricePerLiter: 13500, sortOrder: 2 });
  const t1 = await api('POST', '/fuel/tanks', { number: 1, name: 'Tsisterna 1', fuelTypeId: String(ai92.body.id), capacityLiters: 20000 });
  const t2 = await api('POST', '/fuel/tanks', { number: 2, name: 'Tsisterna 2', fuelTypeId: String(ai95.body.id), capacityLiters: 20000 });
  await api('POST', '/tank/events', { type: 'delivery', tankId: String(t1.body.id), liters: 10000, costAmount: 100000000 });
  await api('POST', '/tank/events', { type: 'delivery', tankId: String(t2.body.id), liters: 10000, costAmount: 115000000 });
  check('2 products + 2 tanks with 10000 L each', ai92.body?.id && ai95.body?.id && t1.body?.id && t2.body?.id);

  const n1 = await api('POST', '/columns', {
    number: 1, name: 'K1 / AI-92', comPort: PORT, protocol: 'dart', deviceAddress: 1,
    dispenserNumber: 1, nozzleNumber: 1, fuelTypeId: String(ai92.body.id), tankId: String(t1.body.id),
  });
  const n2 = await api('POST', '/columns', {
    number: 2, name: 'K1 / AI-95', comPort: PORT, protocol: 'dart', deviceAddress: 2,
    dispenserNumber: 1, nozzleNumber: 2, fuelTypeId: String(ai95.body.id), tankId: String(t2.body.id),
  });
  check('two nozzles saved on the same port', n1.status === 201 && n2.status === 201, JSON.stringify([n1.body, n2.body]).slice(0, 300));
  for (const c of [n1.body, n2.body]) await api('PATCH', `/columns/${c.id}`, { active: true });
  const connected = await waitFor(async () => {
    const list = await columns();
    return list.filter((c) => c.connected).length === 2 ? list : null;
  }, 40000, 1000);
  check('both nozzles connected', !!connected, JSON.stringify((await columns()).map((c) => [c.number, c.connected, c.status])));

  // A third pump on the same line, not set up yet: found by the scan, the two in use are not asked.
  const scan = await api('POST', '/columns/scan-dart', { comPort: PORT });
  const addrs = (scan.body?.found ?? []).map((f) => f.address);
  check('the scan finds the pumps nobody has set up and skips the ones in use', scan.status === 201 && JSON.stringify(scan.body?.used) === '[1,2]' && addrs.includes(3) && !addrs.includes(1) && !addrs.includes(2) && !addrs.includes(20), JSON.stringify(scan.body));

  // The pumps woke up with 13000 in them; the ERP says 12000 / 13500.
  const priced = await waitFor(async () => (await pumpPrice(1)) === 12000 && (await pumpPrice(2)) === 13500, 40000, 1000);
  check('the pumps were brought to the ERP prices without anyone pressing a button (12000 / 13500)', !!priced,
    JSON.stringify((await api('GET', '/columns/price-status')).body));
  check('nothing was booked at connect', (await sales()).length === 0, JSON.stringify(await sales()).slice(0, 300));

  // ── open the shift ──
  const shift = await api('POST', '/shifts/open');
  check('open shift', shift.status === 201, JSON.stringify(shift.body).slice(0, 200));
  check('shift open snapshots both tanks (10000 / 10000) and both prices',
    snapTank(shift.body?.tanksAtOpen, 1)?.liters === 10000 && snapTank(shift.body?.tanksAtOpen, 2)?.liters === 10000 &&
      snapPrice(shift.body?.pricesAtOpen, 'AI-92')?.pricePerLiter === 12000 && snapPrice(shift.body?.pricesAtOpen, 'AI-95')?.pricePerLiter === 13500,
    JSON.stringify([shift.body?.tanksAtOpen, shift.body?.pricesAtOpen]));
  const pv0 = await waitFor(async () => {
    const p = (await api('GET', `/shifts/${shift.body.id}/reconcile-preview`)).body;
    return p?.perColumn?.length === 2 && p.perColumn.every((c) => c.open902 != null) ? p : null;
  }, 20000, 1000);
  const pc0 = (n) => pv0?.perColumn?.find((c) => c.columnNumber === n);
  check(`the shift opened on the pumps' own totalizers, to the millilitre (${TOTAL1} / ${TOTAL2})`,
    near(pc0(1)?.open902, TOTAL1) && near(pc0(2)?.open902, TOTAL2), JSON.stringify(pv0?.perColumn));

  // One ERP order: the fake customer lifts the nozzle, the pump stops at the preset.
  async function fill(col, body, expectLiters) {
    const st = await api('POST', `/columns/${col.id}/start-fill`, { paymentMethod: 'cash', ...body });
    if (st.status >= 300) return { err: `start ${st.status} ${JSON.stringify(st.body)}` };
    let live = 0;
    const done = await waitFor(async () => {
      const c = await column(col.id);
      if (c && c.status === 'filling') live = Math.max(live, Number(c.liveLiters) || 0);
      return c && Number(c.liveLiters) >= expectLiters - 0.001 && c.status !== 'filling' ? c : null;
    }, 60000, 400);
    if (!done) return { err: `fill did not finish: ${JSON.stringify(await column(col.id))}` };
    // Nobody presses Sbros: the fake customer hangs the nozzle up and the station saves.
    const saved = await waitFor(async () => {
      const c = await column(col.id);
      return c && c.status !== 'filling' && !(Number(c.liveLiters) > 0) && c.orderLiters == null ? c : null;
    }, 15000, 400);
    if (!saved) return { err: `not saved on hang-up: ${JSON.stringify(await column(col.id)).slice(0, 300)}` };
    return { ok: true, live };
  }

  // ── order in litres ──
  const f1 = await fill(n1.body, { litersTarget: 10 }, 10);
  check('ERP order: 10 L on nozzle 1', !!f1.ok, f1.err);
  check('the dashboard saw the litres run while the fill was on', f1.ok && f1.live > 0 && f1.live <= 10, `live=${f1.live}`);
  const s1 = await waitFor(async () => { const s = await salesOf(1); return s.length ? s : null; }, 15000, 500);
  check('sale: 10 L × 12000 = 120000, AI-92, tank 1, from the ERP',
    s1?.length === 1 && Number(s1[0].liters) === 10 && Number(s1[0].pricePerLiter) === 12000 && Number(s1[0].amount) === 120000 &&
      s1[0].fuelCode === 'AI-92' && String(s1[0].tankId) === String(t1.body.id) && s1[0].reason === 'pos',
    JSON.stringify(s1));
  check(`the sale carries the pump's totalizer after the fill (${(TOTAL1 + 10).toFixed(3)})`, s1 && near(s1[0].lifetimeCounterL, TOTAL1 + 10), JSON.stringify(s1?.[0]?.lifetimeCounterL));

  // ── order in so'm: goes out as floored litres, money = litres × ERP price ──
  const f2 = await fill(n2.body, { amountTarget: 50000 }, 3.69);
  check("ERP order: 50 000 so'm on nozzle 2", !!f2.ok, f2.err);
  const s2 = await waitFor(async () => { const s = await salesOf(2); return s.length ? s : null; }, 15000, 500);
  const l2 = Number(s2?.[0]?.liters);
  check("sale: the litres of 50 000 so'm at 13500, never more money than paid",
    s2?.length === 1 && l2 > 3.69 && l2 <= 50000 / 13500 && Number(s2[0].amount) === Math.round(l2 * 13500) && Number(s2[0].amount) <= 50000 &&
      s2[0].fuelCode === 'AI-95' && String(s2[0].tankId) === String(t2.body.id),
    JSON.stringify(s2));

  // ── a product price changes in the middle of the shift ──
  // (12077 also makes the fake attendant lift nozzle 1 with no ERP order.)
  const price = await api('POST', `/fuel/types/${ai92.body.id}/price`, { pricePerLiter: 12077 });
  check('AI-92 price → 12077, pushed to its one nozzle and accepted',
    price.status === 201 && Number(price.body?.fuelType?.pricePerLiter) === 12077 && price.body?.hardware?.length === 1 && price.body.hardware[0].ok,
    JSON.stringify(price.body).slice(0, 300));
  check('…the pump confirms the new price, the other nozzle keeps its own',
    !!(await waitFor(async () => (await pumpPrice(1)) === 12077 && (await pumpPrice(2)) === 13500, 15000, 500)),
    JSON.stringify((await api('GET', '/columns/price-status')).body));
  const hist = (await api('GET', '/settings/price-history')).body;
  check('price history names the product (AI-92 12000 → 12077)',
    hist?.items?.some((h) => h.fuelCode === 'AI-92' && Number(h.newPrice) === 12077 && Number(h.oldPrice) === 12000), JSON.stringify(hist?.items?.[0]));

  // ── a fill nobody ordered in the ERP: nozzle lifted at the pump ──
  const sp = await waitFor(async () => { const s = await salesOf(1); return s.length >= 2 ? s : null; }, 60000, 500);
  const pult = sp?.find((s) => s.reason === 'trk');
  check('a fill started at the pump is released, counted and booked by itself: 5 L × 12077 = 60385',
    !!pult && Number(pult.liters) === 5 && Number(pult.pricePerLiter) === 12077 && Number(pult.amount) === 60385 && pult.fuelCode === 'AI-92',
    JSON.stringify(sp));
  check(`…with the totalizer after it (${(TOTAL1 + 15).toFixed(3)})`, pult && near(pult.lifetimeCounterL, TOTAL1 + 15), JSON.stringify(pult?.lifetimeCounterL));
  await sleep(4000);
  check('…and booked once', (await salesOf(1)).length === 2, JSON.stringify(await salesOf(1)));
  const idle1 = await waitFor(async () => {
    const c = await column(n1.body.id);
    return c && c.status !== 'filling' && !(Number(c.liveLiters) > 0) && !(Number(c.liveAmount) > 0) ? c : null;
  }, 10000, 500);
  check('…and the card is free again: nothing left waiting for Sbros', !!idle1, JSON.stringify(await column(n1.body.id)).slice(0, 300));
  const lf = async () => (await column(n1.body.id))?.lastFill;
  const kept = await lf();
  check('…but still shows what was pumped: 5 L, 60385', Number(kept?.liters) === 5 && Number(kept?.amount) === 60385, JSON.stringify(kept));
  await sleep(7000);
  check('…until somebody clears it', Number((await lf())?.liters) === 5, JSON.stringify(await lf()));
  const clr = await api('POST', `/columns/${n1.body.id}/clear-last-fill`);
  check("the card's Sbros takes it off and books nothing", clr.status === 201 && (await lf()) === null && (await salesOf(1)).length === 2, JSON.stringify([clr.status, await lf()]));

  // ── the next order uses the new price and is not confused by the pump's old litres ──
  const f3 = await fill(n1.body, { litersTarget: 2 }, 2);
  check('ERP order: 2 L on nozzle 1 after the pult fill', !!f3.ok, f3.err);
  check('an order saved on hang-up stays on the card too', !!(await waitFor(async () => Number((await lf())?.liters) === 2, 5000, 300)), JSON.stringify(await lf()));
  const s3 = await waitFor(async () => { const s = await salesOf(1); return s.length >= 3 ? s : null; }, 15000, 500);
  const newest = s3?.find((s) => Number(s.liters) === 2);
  check('sale: 2 L × 12077 = 24154', !!newest && Number(newest.amount) === 24154 && newest.reason === 'pos', JSON.stringify(s3));

  // ── the line drops and comes back: the pump still shows its last fill ──
  const off = await api('PATCH', `/columns/${n1.body.id}`, { active: false, deactivationReason: 'e2e reconnect' });
  await sleep(1500);
  const on = await api('PATCH', `/columns/${n1.body.id}`, { active: true });
  const back = await waitFor(async () => { const c = await column(n1.body.id); return c?.connected ? c : null; }, 40000, 1000);
  check('nozzle 1 reconnects', off.status < 300 && on.status < 300 && !!back, JSON.stringify([off.status, on.status, back?.connected]));
  await sleep(8000);
  const all = await sales();
  check('a reconnect books nothing: still 3 sales on nozzle 1, 1 on nozzle 2, none "lost"',
    all.filter((s) => s.columnNumber === 1).length === 3 && all.filter((s) => s.columnNumber === 2).length === 1 && !all.some((s) => s.reason === 'lost'),
    JSON.stringify(all.map((s) => [s.columnNumber, s.liters, s.reason])));

  // ── tanks ──
  const tk = (await api('GET', '/fuel/tanks')).body;
  const lvl = (n) => tk.find((t) => t.number === n)?.liters;
  check('tank 1 fell by 17 L, tank 2 by its own fill only', near(lvl(1), 10000 - 17) && near(lvl(2), 10000 - l2), JSON.stringify([lvl(1), lvl(2)]));

  // ── shift detail and close ──
  const preview = (await api('GET', `/shifts/${shift.body.id}/reconcile-preview`)).body;
  const pcol = (n) => preview?.perColumn?.find((c) => c.columnNumber === n);
  check('reconcile preview: nozzle 1 dispensed 17 L by its totalizer, 17 L recorded, difference 0',
    near(pcol(1)?.dispensed, 17) && near(pcol(1)?.recorded, 17) && near(pcol(1)?.diff, 0) && pcol(1)?.fuelCode === 'AI-92' && pcol(1)?.pricePerLiter === 12077 &&
      pcol(1)?.recordedAmount === 120000 + 60385 + 24154,
    JSON.stringify(pcol(1)));
  check('reconcile preview: nozzle 2 balances too', near(pcol(2)?.dispensed, l2) && near(pcol(2)?.recorded, l2) && near(pcol(2)?.diff, 0) && pcol(2)?.fuelCode === 'AI-95',
    JSON.stringify(pcol(2)));
  check('reconcile preview totals: nothing unaccounted', near(preview?.totalDiff, 0) && near(preview?.totalDispensed, 17 + l2), JSON.stringify({ d: preview?.totalDispensed, r: preview?.totalRecorded, diff: preview?.totalDiff }));

  const detail = (await api('GET', `/shifts/${shift.body.id}`)).body;
  const money = 120000 + 60385 + 24154 + Math.round(l2 * 13500);
  check('shift detail before close: 4 sales, the litres and the money add up',
    Number(detail?.totalTransactions) === 4 && near(detail?.totalLiters, 17 + l2) && Number(detail?.totalAmount) === money,
    JSON.stringify({ c: detail?.totalTransactions, l: detail?.totalLiters, a: detail?.totalAmount, want: [4, 17 + l2, money] }));

  const pre = (await api('GET', `/shifts/${shift.body.id}/close-precheck`)).body;
  check('close precheck: nothing running, nothing waiting for Sbros', pre?.ok === true, JSON.stringify(pre));
  const closed = await api('POST', `/shifts/${shift.body.id}/close`);
  check('close shift', closed.status === 201 && closed.body?.status === 'closed', JSON.stringify(closed.body).slice(0, 300));
  check('shift close snapshots both tanks and the changed price; the open price is kept',
    near(snapTank(closed.body?.tanksAtClose, 1)?.liters, 9983) && near(snapTank(closed.body?.tanksAtClose, 2)?.liters, 10000 - l2) &&
      snapPrice(closed.body?.pricesAtClose, 'AI-92')?.pricePerLiter === 12077 && snapPrice(closed.body?.pricesAtOpen, 'AI-92')?.pricePerLiter === 12000 &&
      snapPrice(closed.body?.pricesAtClose, 'AI-95')?.pricePerLiter === 13500,
    JSON.stringify([closed.body?.tanksAtClose, closed.body?.pricesAtClose]));
  const after = await sales();
  check('closing booked no correction sale (the totalizers and the sales agree)', after.length === 4 && !after.some((s) => s.reason === 'lost'),
    JSON.stringify(after.map((s) => [s.columnNumber, s.liters, s.reason])));
  const comments = await api('GET', `/shifts/${shift.body.id}/comments`);
  check('no tank-mismatch and no counter comment on the shift',
    Array.isArray(comments.body) && !comments.body.some((c) => /nomuvofiqligi|hisoblagich/i.test(c.body)), JSON.stringify(comments.body));
  const done = (await api('GET', `/shifts/${shift.body.id}`)).body;
  check('closed shift detail keeps its totals',
    done?.status === 'closed' && Number(done?.totalTransactions) === 4 && near(done?.totalLiters, 17 + l2) && Number(done?.totalAmount) === money,
    JSON.stringify({ s: done?.status, c: done?.totalTransactions, l: done?.totalLiters, a: done?.totalAmount }));

  // ── the next shift starts where this one stopped ──
  const shift2 = await api('POST', '/shifts/open');
  check('open the next shift', shift2.status === 201, JSON.stringify(shift2.body).slice(0, 200));
  const pv2 = await waitFor(async () => {
    const p = (await api('GET', `/shifts/${shift2.body.id}/reconcile-preview`)).body;
    return p?.perColumn?.length === 2 && p.perColumn.every((c) => c.open902 != null) ? p : null;
  }, 20000, 1000);
  const pc2 = (n) => pv2?.perColumn?.find((c) => c.columnNumber === n);
  check('the next shift opens on the closing totalizers and starts at zero',
    near(pc2(1)?.open902, TOTAL1 + 17) && near(pc2(2)?.open902, TOTAL2 + l2) && near(pv2?.totalDispensed, 0) && near(pv2?.totalDiff, 0),
    JSON.stringify(pv2?.perColumn));
  check('…with the tanks as the last shift left them',
    near(snapTank(shift2.body?.tanksAtOpen, 1)?.liters, 9983) && snapPrice(shift2.body?.pricesAtOpen, 'AI-92')?.pricePerLiter === 12077,
    JSON.stringify([shift2.body?.tanksAtOpen, shift2.body?.pricesAtOpen]));
  check('still four sales in all', (await sales()).length === 4, `count=${(await sales()).length}`);

  // ── an order stopped half way (STOP has not been tried on the real dispenser yet) ──
  const st = await api('POST', `/columns/${n2.body.id}/start-fill`, { litersTarget: 10, paymentMethod: 'cash' });
  const running = await waitFor(async () => { const c = await column(n2.body.id); return c && c.status === 'filling' && Number(c.liveLiters) >= 2 ? c : null; }, 40000, 300);
  check('the next fill takes the last one off the card', !!running && running.lastFill === null, JSON.stringify(running?.lastFill));
  const stop = await api('POST', `/columns/${n2.body.id}/stop-fill`);
  const halted = await waitFor(async () => { const c = await column(n2.body.id); return c && c.status !== 'filling' ? c : null; }, 15000, 300);
  await sleep(1500);
  const sbStop = await api('POST', `/columns/${n2.body.id}/sbros`, { paymentMethod: 'cash' });
  check('an order of 10 L is stopped half way and saved', st.status < 300 && !!running && stop.status < 300 && !!halted && sbStop.status < 300,
    JSON.stringify([st.status, !!running, stop.status, stop.body, !!halted, sbStop.status, sbStop.body]).slice(0, 400));
  const afterSb = await column(n2.body.id);
  check("the operator's own Sbros leaves nothing on the card", !!afterSb && afterSb.lastFill === null, JSON.stringify(afterSb?.lastFill));
  const sStop = await waitFor(async () => { const x = await salesOf(2); return x.length >= 2 ? x : null; }, 15000, 500);
  const part = sStop?.find((x) => String(x.shiftId) === String(shift2.body.id));
  const lp = Number(part?.liters);
  check('sale: only the litres that ran, at 13500',
    !!part && lp >= 2 && lp < 10 && Number(part.amount) === Math.round(lp * 13500) && near(part.lifetimeCounterL, TOTAL2 + l2 + lp),
    JSON.stringify(sStop));
  const pv3 = (await api('GET', `/shifts/${shift2.body.id}/reconcile-preview`)).body;
  check('…and the totalizer agrees with it', near(pv3?.totalDispensed, lp) && near(pv3?.totalDiff, 0), JSON.stringify({ d: pv3?.totalDispensed, diff: pv3?.totalDiff, lp }));

  // ── an order stopped BEFORE the nozzle is lifted: the release is gone at once ──
  // (the fake customer lifts 4 s after the release, so Stop goes out right away)
  const stE = await api('POST', `/columns/${n2.body.id}/start-fill`, { litersTarget: 5, paymentMethod: 'cash' });
  const spE = await api('POST', `/columns/${n2.body.id}/stop-fill`);
  const cE = await column(n2.body.id);
  check('Stop before the fill begins cancels the order', stE.status < 300 && spE.status < 300 && cE?.status !== 'filling' && !cE?.doseArmed && cE?.orderLiters == null && !(Number(cE?.liveLiters) > 0),
    JSON.stringify([stE.status, spE.status, spE.body, cE?.status, cE?.doseArmed, cE?.orderLiters, cE?.liveLiters]));

  // ── the price goes back; the pump's old litres do not block it ──
  const priceBack = await api('POST', `/fuel/types/${ai92.body.id}/price`, { pricePerLiter: 12000 });
  check('AI-92 price → 12000 again, accepted by the pump', priceBack.status === 201 && priceBack.body?.hardware?.[0]?.ok === true &&
    !!(await waitFor(async () => (await pumpPrice(1)) === 12000, 15000, 500)), JSON.stringify(priceBack.body).slice(0, 300));
  await sleep(6000);
  // Statistics: the 902 span of a column counts its FIRST fill too (it starts before
  // that sale's reading), so a day with no gaps shows the litres that were sold.
  const d0 = new Date(Date.now() - 86400000).toISOString();
  const rank = (await api('GET', `/statistics/columns?from=${encodeURIComponent(d0)}&to=${encodeURIComponent(new Date(Date.now() + 60000).toISOString())}`)).body;
  check('statistics: litres by the 902 equal the litres sold, per nozzle', Array.isArray(rank) && rank.length > 0 && rank.every((x) => near(x.dispensed, x.liters)), JSON.stringify(rank));
  check('five sales in all, none "lost"', (await sales()).length === 5 && !(await sales()).some((x) => x.reason === 'lost'),
    JSON.stringify((await sales()).map((x) => [x.columnNumber, x.liters, x.reason])));

  // ── «Terminaldan quyishga ruxsat» off on nozzle 1 (a price ending in 77 sends the fake attendant) ──
  const lock = await api('PATCH', `/columns/${n1.body.id}`, { terminalFill: false });
  check('terminal fills switched off for nozzle 1 only', lock.status === 200 && (await column(n1.body.id)).terminalFill === false && (await column(n2.body.id)).terminalFill === true, JSON.stringify(lock.body).slice(0, 200));
  check('…and the save left the pump connected', (await column(n1.body.id)).connected === true && (await pumpPrice(1)) != null);
  const p77 = await api('POST', `/fuel/types/${ai92.body.id}/price`, { pricePerLiter: 12077 });
  check('…so the next price goes straight to it', p77.body?.hardware?.[0]?.ok === true, JSON.stringify(p77.body?.hardware));
  const asks = await waitFor(async () => { const c = await column(n1.body.id); return c.needsOrder ? c : null; }, 9000, 300);
  check('a nozzle lifted without an order: the card asks for an ERP order', !!asks && asks.status !== 'filling');
  const calm = await waitFor(async () => { const c = await column(n1.body.id); return c.needsOrder ? null : c; }, 14000, 300);
  check('…gone once it is hung up, nothing sold', !!calm && (await sales()).length === 5, `count=${(await sales()).length}`);
  const fl = await fill(n1.body, { litersTarget: 2 }, 2);
  check('an ERP order still runs on the locked nozzle', !!fl.ok, fl.err);
  const six = await waitFor(async () => { const l = await sales(); return l.length === 6 ? l : null; }, 15000, 500);
  check('…and is booked at 12077', !!six && six.some((x) => Number(x.liters) === 2 && Number(x.pricePerLiter) === 12077 && x.reason === 'pos'));
  check('until now a terminal fill was booked as card', (await sales()).some((x) => Number(x.liters) === 5 && x.reason === 'trk' && x.paymentMethod === 'card'));
  const badPay = await api('PATCH', '/settings', { defaultPaymentMethod: 'debt' });
  const setPay = await api('PATCH', '/settings', { defaultPaymentMethod: 'humo' });
  check('default tender → humo (debt is refused), told to the fill dialog', badPay.status === 400 && setPay.status === 200 && (await api('GET', '/settings/layout')).body?.defaultPaymentMethod === 'humo');
  await api('PATCH', `/columns/${n1.body.id}`, { terminalFill: true });
  await api('POST', `/fuel/types/${ai92.body.id}/price`, { pricePerLiter: 12177 });
  const seven = await waitFor(async () => { const l = await sales(); return l.length === 7 ? l : null; }, 60000, 700);
  check('switched on again: the attendant fills 5 L from the terminal, booked as humo', !!seven && seven.some((x) => Number(x.liters) === 5 && Number(x.pricePerLiter) === 12177 && x.paymentMethod === 'humo'), JSON.stringify((await sales()).slice(0, 1)));

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error('E2E crashed:', e); process.exit(1); });
