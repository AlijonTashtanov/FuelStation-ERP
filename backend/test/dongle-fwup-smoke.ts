/**
 * Host-side pin of the edge's part of protocol v1.6 — the board firmware update
 * (hybrid docs/PROTOCOL-A5.md §19): the driver stages a .pbfw exactly as the contract says
 * (DETACH · BEGIN with the 64 B header · CHUNK × n with sequential offsets and ≤ 240 B · END
 * with the 64 B signature · APPLY), tears the link down as "expected" afterwards, re-ATTACHes
 * after a refusal, decodes UPDATE_STATUS, never sends anything to a device without the
 * capability, and the catalog keeps the newest image per chip.
 *
 * Run:  npx ts-node test/dongle-fwup-smoke.ts      (from backend/)
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import * as path from 'path';
import { DonglePumpDriver } from '../src/modules/columns/pump/dongle/dongle-pump-driver';
import type { IDongleLink } from '../src/modules/columns/pump/dongle/dongle-link';
import {
  Caps,
  Ev,
  Op,
  PROTO_VERSION,
  REQUEST_TIMEOUT_MS,
  RESPONSE_FLAG,
  Result,
  FWUP_CHUNK_MAX,
  FwupErr,
  Writer,
  writeSnapshot,
  type Frame,
  type Snapshot,
} from '../src/modules/columns/pump/dongle/frame';
import { BOOT_RESULT, BOOT_RESULT_NAMES, parsePbfw, PBFW_HDR_SIZE, PBFW_SIG_SIZE, PBFW_MAGIC, PBFW_TRIAL_MAX } from '../src/modules/columns/pump/dongle/pbfw';

let passed = 0;
let failed = 0;
function check(name: string, cond: boolean, detail = ''): void {
  if (cond) {
    passed++;
    console.log(`  OK   ${name}`);
  } else {
    failed++;
    console.log(`  FAIL ${name}${detail ? ` — ${detail}` : ''}`);
  }
}

const IDLE: Snapshot = {
  liveState: 'idle',
  flags: 0,
  fsmKind: 1,
  lastCode: 5,
  litersMl: 0,
  amountSom: 0,
  pumpPrice: 7900,
} as unknown as Snapshot;

/** A .pbfw with a given chip / version / image length (the signature is not checked on the edge). */
function makePbfw(chip: number, verBcd: number, imageLen: number): Buffer {
  const hdr = Buffer.alloc(PBFW_HDR_SIZE, 0);
  hdr.writeUInt32LE(PBFW_MAGIC, 0);
  hdr[4] = 1;
  hdr[5] = chip;
  hdr.writeUInt16LE(verBcd, 6);
  hdr.writeUInt32LE(imageLen, 8);
  hdr.writeUInt32LE(0x12345678, 12);
  const body = Buffer.alloc(imageLen);
  for (let i = 0; i < imageLen; i++) body[i] = (i * 7 + 3) & 0xff;
  const sig = Buffer.alloc(PBFW_SIG_SIZE, 0xee);
  return Buffer.concat([hdr, body, sig]);
}

/** A scripted board with a staging sector: answers the v1.6 requests the way fw 0.10 does. */
class Board implements IDongleLink {
  isOpen = false;
  readonly parserStats = { frames: 0, noiseBytes: 0, badCrc: 0, badLength: 0, gapAborts: 0 };
  readonly requests: Array<{ op: number; payload: Buffer }> = [];
  staging: Buffer | null = null; // what BEGIN/CHUNK/END wrote (header | ciphertext | signature)
  open_ = false;
  next = 0;
  imageLen = 0;
  refuseBegin: number | null = null; // an err byte to answer BEGIN with
  refuseBeginResult: number | null = null; // a RESULT to refuse the BEGIN request itself with (e.g. ERR_BUSY)
  bootStatus = Buffer.from([0, 1, 1, 0x10, 0x00, 2, 1, 0x09, 0x00, 0x10, 0x00, 0, 0]); // err·avail·staged·ver·boot INSTALLED v1 0.09→0.10·trial 0·attempt 0
  private handler: (f: Frame) => void = () => undefined;
  private evseq = 0;
  constructor(
    readonly board: number,
    readonly caps: number,
    readonly fwVer = 0x0010,
  ) {}
  async open(): Promise<void> {
    this.isOpen = true;
  }
  async close(): Promise<void> {
    this.isOpen = false;
  }
  onFrame(handler: (f: Frame) => void): void {
    this.handler = handler;
  }
  flushGap(): void {}
  private deliver(seq: number, op: number, payload: Buffer): void {
    setImmediate(() => this.handler({ seq, op, payload }));
  }
  private respond(seq: number, op: number, result: number, body?: Buffer): void {
    const head = writeSnapshot(new Writer().u8(result), IDLE).toBuffer();
    this.deliver(seq, op | RESPONSE_FLAG, body ? Buffer.concat([head, body]) : head);
  }
  private event(op: number): void {
    const seq = this.evseq;
    this.evseq = (this.evseq + 1) & 0xff;
    this.deliver(seq, op, writeSnapshot(new Writer().u8(seq), IDLE).toBuffer());
  }
  async send(frame: Buffer): Promise<void> {
    const len = frame[1]!;
    const seq = frame[2]!;
    const op = frame[3]!;
    const payload = Buffer.from(frame.subarray(4, 4 + len));
    if (op === Op.KEEPALIVE) return;
    this.requests.push({ op, payload });
    switch (op) {
      case Op.HELLO:
        this.respond(
          seq,
          op,
          Result.OK,
          new Writer().u16(PROTO_VERSION).u16(this.fwVer).u32(this.caps).u8(0).u8(0).u32(0).u32(1234).ascii('AZP0TMJC3ADG', 12).u8(this.board).toBuffer(),
        );
        return;
      case Op.ATTACH:
        this.event(Ev.CONNECTED);
        this.respond(seq, op, Result.OK);
        return;
      case Op.DETACH:
        this.respond(seq, op, Result.OK);
        return;
      case Op.UPDATE_BEGIN: {
        if (payload.length !== PBFW_HDR_SIZE) return this.respond(seq, op, Result.ERR_BAD_LENGTH);
        if (this.refuseBeginResult != null) return this.respond(seq, op, this.refuseBeginResult);
        if (this.refuseBegin != null) return this.respond(seq, op, Result.OK, Buffer.from([this.refuseBegin]));
        if (payload[5] !== this.board) return this.respond(seq, op, Result.OK, Buffer.from([FwupErr.CHIP]));
        this.imageLen = payload.readUInt32LE(8);
        this.staging = Buffer.alloc(PBFW_HDR_SIZE + this.imageLen + PBFW_SIG_SIZE, 0xff);
        payload.copy(this.staging, 0);
        this.open_ = true;
        this.next = 0;
        return this.respond(seq, op, Result.OK, Buffer.from([0]));
      }
      case Op.UPDATE_CHUNK: {
        const n = payload.length - 4;
        if (payload.length < 8 || n > FWUP_CHUNK_MAX || n % 4) return this.respond(seq, op, Result.ERR_BAD_LENGTH);
        if (!this.open_) return this.respond(seq, op, Result.OK, Buffer.from([FwupErr.NOT_OPEN]));
        const off = payload.readUInt32LE(0);
        if (off !== this.next || off + n > this.imageLen) return this.respond(seq, op, Result.OK, Buffer.from([FwupErr.SEQUENCE]));
        payload.copy(this.staging!, PBFW_HDR_SIZE + off, 4);
        this.next = off + n;
        return this.respond(seq, op, Result.OK, new Writer().u8(0).u32(this.next).toBuffer());
      }
      case Op.UPDATE_END: {
        if (payload.length !== PBFW_SIG_SIZE) return this.respond(seq, op, Result.ERR_BAD_LENGTH);
        if (!this.open_ || this.next !== this.imageLen) return this.respond(seq, op, Result.OK, Buffer.from([FwupErr.SEQUENCE]));
        payload.copy(this.staging!, PBFW_HDR_SIZE + this.imageLen);
        this.open_ = false;
        return this.respond(seq, op, Result.OK, new Writer().u8(0).u16(this.staging!.readUInt16LE(6)).toBuffer());
      }
      case Op.UPDATE_APPLY:
        return this.respond(seq, op, Result.OK, Buffer.from([0]));
      case Op.UPDATE_STATUS:
        return this.respond(seq, op, Result.OK, this.bootStatus);
      default:
        this.respond(seq, op, Result.ERR_UNKNOWN_OP);
    }
  }
}

const quiet = { log: () => undefined, warn: () => undefined, error: () => undefined };
function driverOn(board: Board): DonglePumpDriver {
  return new DonglePumpDriver(
    { columnId: 'c1', comPort: 'COMX', baudRate: 9600, address: 1, columnNumber: 1 },
    { linkFactory: () => board, keepaliveMs: 0, log: quiet },
  );
}
const ops = (b: Board) => b.requests.map((r) => r.op);

async function main(): Promise<void> {
  console.log('dongle v1.6 firmware-update smoke');
  check('v1.7 ids (PROTO_VERSION now 0x0108, v1.8): Caps.FW_UPDATE bit 11 · ops 0x20-0x24 · chunk 240', PROTO_VERSION === 0x0108 && Caps.FW_UPDATE === 0x800 && Op.UPDATE_BEGIN === 0x20 && Op.UPDATE_STATUS === 0x24 && FWUP_CHUNK_MAX === 240);
  check('host timeouts: BEGIN and END ≥ 10 s (the erase, the verify)', REQUEST_TIMEOUT_MS[Op.UPDATE_BEGIN] >= 10000 && REQUEST_TIMEOUT_MS[Op.UPDATE_END] >= 10000);

  const image = makePbfw(3, 0x0011, 3000);
  const hdr = parsePbfw(image);
  check('parsePbfw: chip F401, 0.11, 3000 B', !!hdr && hdr.chip === 3 && hdr.chipName === 'F401' && hdr.fwVersion === '0.11' && hdr.imageLen === 3000);
  check('parsePbfw refuses a truncated / foreign file', parsePbfw(image.subarray(0, image.length - 1)) === null && parsePbfw(Buffer.alloc(200, 0)) === null);

  console.log('the C contract, when the firmware repo is beside this one (copied tables pinned to their source):');
  {
    const fw = path.resolve(__dirname, '..', '..', '..', 'azs-erp-firmware-hybrid');
    const pbfwH = path.join(fw, 'boot', 'f4', 'core', 'pbfw.h');
    const coreH = path.join(fw, 'boot', 'f4', 'core', 'boot_core.h');
    const sessC = path.join(fw, 'common', 'session.c');
    if (existsSync(pbfwH) && existsSync(coreH) && existsSync(sessC)) {
      const grab = (file: string, re: RegExp): Record<string, number> => {
        const out: Record<string, number> = {};
        for (const m of readFileSync(file, 'utf8').matchAll(re)) out[m[1]!] = parseInt(m[2]!, m[2]!.startsWith('0x') ? 16 : 10);
        return out;
      };
      const same = (a: Record<string, number>, b: Record<string, number>) => Object.keys(a).length === Object.keys(b).length && Object.entries(a).every(([k, v]) => b[k] === v);
      const cBoot = grab(pbfwH, /PBFW_BOOT_([A-Z_]+)\s*=\s*(0x[0-9A-Fa-f]+|\d+)/g);
      const cErr = { ...grab(coreH, /PBFW_E_([A-Z_]+)\s*=\s*(0x[0-9A-Fa-f]+|\d+)/g), ...grab(sessC, /FWUP_E_([A-Z_]+)\s*=\s*(0x[0-9A-Fa-f]+|\d+)/g) };
      const tsErr: Record<string, number> = { ...FwupErr };
      delete tsErr.OK;
      check('BOOT_RESULT equals pbfw.h PBFW_BOOT_* (names and values)', same(cBoot, { ...BOOT_RESULT }), JSON.stringify([cBoot, BOOT_RESULT]));
      check('BOOT_RESULT_NAMES names every PBFW_BOOT_* value', Object.entries(cBoot).every(([k, v]) => BOOT_RESULT_NAMES[v] === k));
      check('FwupErr equals PBFW_E_* (boot_core.h) + FWUP_E_* (session.c)', same(cErr, tsErr), JSON.stringify([cErr, tsErr]));
      const trialMax = /PBFW_TRIAL_MAX\s+(\d+)/.exec(readFileSync(pbfwH, 'utf8'));
      check('PBFW_TRIAL_MAX equals pbfw.h', !!trialMax && parseInt(trialMax[1]!, 10) === PBFW_TRIAL_MAX);
    } else console.log('  (skipped: ../azs-erp-firmware-hybrid is not beside this repo)');
  }

  console.log('a pult bridge F401 with the capability (caps 0xFC9, fw 0.10):');
  {
    const b = new Board(3, 0xfc9);
    const d = driverOn(b);
    const lost: any[] = [];
    d.on('lost', (p) => lost.push(p));
    await d.open();
    check('fwUpdateSupported from HELLO caps bit 11', d.fwUpdateSupported === true);
    b.requests.length = 0;
    const progress: number[] = [];
    const r = await d.updateFirmware(image, (p) => progress.push(p.sent));
    check('updateFirmware ok, staged version 0.11', r.ok === true && r.stagedVersion === '0.11', JSON.stringify(r));
    const seq = ops(b);
    const chunks = b.requests.filter((x) => x.op === Op.UPDATE_CHUNK);
    check('sequence DETACH · BEGIN · CHUNK × 13 · END · APPLY', seq[0] === Op.DETACH && seq[1] === Op.UPDATE_BEGIN && chunks.length === 13 && seq[seq.length - 2] === Op.UPDATE_END && seq[seq.length - 1] === Op.UPDATE_APPLY, seq.map((o) => o.toString(16)).join(' '));
    check('chunks: offsets sequential, 240 B each, the last 120 B', chunks.every((c, i) => c.payload.readUInt32LE(0) === i * 240) && chunks.slice(0, 12).every((c) => c.payload.length === 244) && chunks[12]!.payload.length === 4 + 120);
    check('the staged bytes equal the .pbfw', !!b.staging && Buffer.compare(b.staging, image) === 0);
    check('progress reported up to 3000', progress[progress.length - 1] === 3000 && progress.length === 13);
    await new Promise((r) => setImmediate(r));
    check("the link was torn down and 'lost' carries expected:true", lost.length === 1 && lost[0]?.expected === true && b.isOpen === false, JSON.stringify(lost));
  }

  console.log('refusals re-ATTACH and keep the old firmware:');
  {
    const b = new Board(3, 0xfc9);
    const d = driverOn(b);
    await d.open();
    b.refuseBegin = FwupErr.SIG;
    b.requests.length = 0;
    const r = await d.updateFirmware(image);
    check('BEGIN refused with err SIG → ok:false step begin', r.ok === false && r.step === 'begin' && /SIG/.test(r.error ?? ''), JSON.stringify(r));
    // After every ATTACH the driver reads GET_STATS once (the session watchdog's auto-detach base).
    check('the driver re-ATTACHed (DETACH · BEGIN · ATTACH · GET_STATS)', ops(b).join(',') === [Op.DETACH, Op.UPDATE_BEGIN, Op.ATTACH, Op.GET_STATS].join(','), ops(b).join(','));
    b.refuseBegin = null;
    b.requests.length = 0;
    const r2 = await d.updateFirmware(makePbfw(2, 0x0011, 1000));
    check('an F411 image on an F401: refused before any request', r2.ok === false && r2.step === 'precheck' && r2.error === 'chip_mismatch' && b.requests.length === 0, JSON.stringify(r2));
    b.requests.length = 0;
    const r3 = await d.updateFirmware(Buffer.alloc(100));
    check('not a .pbfw: refused before any request', r3.ok === false && r3.error === 'bad_image' && b.requests.length === 0);
    const s = await d.firmwareStatus();
    check('UPDATE_STATUS decoded: available, staged 1 (0.10), boot INSTALLED v1 0.09 → 0.10, no trial', !!s && s.available && s.staged === 1 && s.stagedVersion === '0.10' && s.bootResultName === 'INSTALLED' && s.bootVersion === 1 && s.fromVersion === '0.09' && s.toVersion === '0.10' && s.trial === 0 && s.attempt === 0, JSON.stringify(s));
    b.bootStatus = Buffer.from([0, 1, 2, 0x11, 0x00, 2, 1, 0x10, 0x00, 0x11, 0x00, 1, 1]);
    const s2 = await d.firmwareStatus();
    check('v1.7 STATUS: installed 0.11 on trial, attempt 1 (unconfirmed)', !!s2 && s2.staged === 2 && s2.trial === 1 && s2.attempt === 1 && s2.bootResultName === 'INSTALLED', JSON.stringify(s2));
    b.bootStatus = Buffer.from([0, 1, 2, 0x11, 0x00, 9, 1, 0x11, 0x00, 0x10, 0x00, 0, 0]);
    const s3 = await d.firmwareStatus();
    check('v1.7 STATUS: ROLLED_BACK 0.11 → 0.10', !!s3 && s3.bootResultName === 'ROLLED_BACK' && s3.fromVersion === '0.11' && s3.toVersion === '0.10', JSON.stringify(s3));
    b.bootStatus = b.bootStatus.subarray(0, 11); // a v1.6 board: the two bytes are missing
    const s4 = await d.firmwareStatus();
    check('a v1.6 STATUS (11 bytes) still decodes, trial 0', !!s4 && s4.bootResultName === 'ROLLED_BACK' && s4.trial === 0 && s4.attempt === 0, JSON.stringify(s4));
    b.bootStatus = Buffer.from([0, 1, 2, 0x12, 0x00, 0x0c, 1, 0x11, 0x00, 0x12, 0x00, 0, 0, 0x12, 0x00]);
    const s5 = await d.firmwareStatus();
    check('v1.7 STATUS with rolledBackVer (15 bytes): REFUSED_ROLLED_BACK, the board remembers 0.12; shorter bodies → null', !!s5 && s5.bootResultName === 'REFUSED_ROLLED_BACK' && s5.rolledBackVersion === '0.12' && s5.rolledBackBcd === 0x0012 && s3?.rolledBackVersion === null && s3?.rolledBackBcd === 0 && s4?.rolledBackVersion === null, JSON.stringify(s5));
    b.refuseBegin = FwupErr.ROLLED_BACK;
    b.requests.length = 0;
    const r5 = await d.updateFirmware(makePbfw(3, 0x0012, 3000));
    check('BEGIN refused with err ROLLED_BACK → ok:false step begin, errCode 0x14 (text for the log), re-ATTACHed', r5.ok === false && r5.step === 'begin' && r5.errCode === FwupErr.ROLLED_BACK && r5.resultCode === undefined && /ROLLED_BACK/.test(r5.error ?? '') && ops(b).join(',') === [Op.DETACH, Op.UPDATE_BEGIN, Op.ATTACH, Op.GET_STATS].join(','), JSON.stringify(r5));
    b.refuseBegin = null;
    b.refuseBeginResult = Result.ERR_BUSY;
    b.requests.length = 0;
    const r6 = await d.updateFirmware(makePbfw(3, 0x0012, 3000));
    check('BEGIN answered RESULT ERR_BUSY (on trial / in use) → step begin, resultCode 13, re-ATTACHed', r6.ok === false && r6.step === 'begin' && r6.resultCode === Result.ERR_BUSY && r6.errCode === undefined && ops(b).join(',') === [Op.DETACH, Op.UPDATE_BEGIN, Op.ATTACH, Op.GET_STATS].join(','), JSON.stringify(r6));
    b.refuseBeginResult = null;
    await d.close();
  }

  console.log('a device WITHOUT the capability (a К ПК dongle, caps 0x69):');
  {
    const b = new Board(1, 0x69, 0x0006);
    const d = driverOn(b);
    await d.open();
    b.requests.length = 0;
    const r = await d.updateFirmware(makePbfw(1, 0x0007, 1000));
    check('fwUpdateSupported false · updateFirmware refused · nothing sent', d.fwUpdateSupported === false && r.ok === false && r.error === 'not_supported' && b.requests.length === 0, JSON.stringify(r));
    check('firmwareStatus null · nothing sent', (await d.firmwareStatus()) === null && b.requests.length === 0);
    await d.close();
  }

  console.log('the catalog keeps the newest image per chip:');
  {
    const { DongleFirmwareService } = await import('../src/modules/columns/firmware/dongle-firmware.service');
    const root = mkdtempSync(path.join(tmpdir(), 'edge-'));
    const sub = path.join(root, 'dongle-fw');
    mkdirSync(sub);
    writeFileSync(path.join(sub, 'pult-bridge-f401-0.11.pbfw'), makePbfw(3, 0x0011, 400));
    writeFileSync(path.join(sub, 'pult-bridge-f401-0.12.pbfw'), makePbfw(3, 0x0012, 400));
    writeFileSync(path.join(sub, 'pult-bridge-f411-0.11.pbfw'), makePbfw(2, 0x0011, 400));
    writeFileSync(path.join(sub, 'junk.pbfw'), Buffer.alloc(300, 7));
    const targets: any[] = [];
    const tick = () => new Promise((r) => setTimeout(r, 30));
    // what the fake bus answers to firmwareStatus(): a board with nothing staged and no rolled-back marker
    const noMarker = { available: true, staged: 0, stagedVersion: null, bootResult: 1, bootResultName: 'NO_STAGING', bootVersion: 1, fromVersion: '0.10', toVersion: null, trial: 0, attempt: 0, rolledBackVersion: null, rolledBackBcd: 0 };
    let status: any = noMarker;
    let begin: any = { ok: true, stagedVersion: '0.12' }; // what the fake bus answers to updateFirmware()
    const bus = { firmwareTargets: () => targets, updateFirmware: async () => begin, firmwareStatus: async () => status };
    const svc = new DongleFirmwareService(bus as any, { emitColumn: () => undefined } as any, { multiTenant: false } as any);
    const dirs = DongleFirmwareService.imageDirs();
    check('image dirs: next to the exe, then the working dir', dirs.length === 2 && dirs.every((d) => d.endsWith('dongle-fw')));
    const cwd = process.cwd();
    process.chdir(root); // the working-dir candidate
    try {
      svc.loadCatalog();
    } finally {
      process.chdir(cwd);
    }
    const snap = svc.snapshot();
    const f401 = snap.catalog.find((c) => c.chip === 3);
    const f411 = snap.catalog.find((c) => c.chip === 2);
    check('F401 → 0.12 (the newest), F411 → 0.11, junk ignored', snap.catalog.length === 2 && f401?.fwVersion === '0.12' && f401.file === 'pult-bridge-f401-0.12.pbfw' && f411?.fwVersion === '0.11', JSON.stringify(snap.catalog));
    targets.push({ columnId: 'c1', columnNumber: 1, info: { board: 3, fwVer: 0x0010, caps: 0xfc9 }, supported: true, idle: true });
    targets.push({ columnId: 'c2', columnNumber: 2, info: { board: 3, fwVer: 0x0012, caps: 0xfc9 }, supported: true, idle: true });
    targets.push({ columnId: 'c3', columnNumber: 3, info: { board: 1, fwVer: 0x0006, caps: 0x69 }, supported: false, idle: true });
    svc.snapshot(); // the first look reads each board's STATUS (its rolled-back marker) before offering anything
    await tick();
    const cols = svc.snapshot().columns;
    const st = (id: string) => cols.find((c) => c.columnId === id);
    check("states: №1 0.10 → 'available' 0.12 · №2 0.12 → 'none' · №3 К ПК → 'unsupported'", st('c1')?.state === 'available' && st('c1')?.available === '0.12' && st('c2')?.state === 'none' && st('c3')?.state === 'unsupported', JSON.stringify(cols.map((c) => [c.columnNumber, c.state, c.current, c.available])));

    console.log('v1.7: the boot rolled the new app back / dropped it before installing:');
    const r1 = await svc.update('c1');
    check("manual update of №1: 'restarting', waiting for 0.12", r1.state === 'restarting', JSON.stringify(r1));
    status = { available: true, staged: 2, stagedVersion: '0.12', bootResult: 9, bootResultName: 'ROLLED_BACK', bootVersion: 1, fromVersion: '0.12', toVersion: '0.10', trial: 0, attempt: 0, rolledBackVersion: '0.12', rolledBackBcd: 0x0012 };
    svc.snapshot(); // №1 is back on 0.10 → the service asks the boot why
    await new Promise((r) => setTimeout(r, 30));
    const c1 = svc.snapshot().columns.find((c) => c.columnId === 'c1');
    check("ROLLED_BACK → 'failed' with the reason, boot result shown, the board's refusal noted", c1?.state === 'failed' && /rolled back by the boot: 0\.12/.test(c1.error ?? '') && c1.bootResult === 'ROLLED_BACK' && c1.refuses === '0.12', JSON.stringify(c1));
    check("0.12 is not offered to №1 again on its own (stays 'failed', not 'available')", svc.snapshot().columns.find((c) => c.columnId === 'c1')?.state === 'failed');
    status = noMarker;
    targets.push({ columnId: 'c4', columnNumber: 4, info: { board: 3, fwVer: 0x0010, caps: 0xfc9 }, supported: true, idle: true });
    const r4 = await svc.update('c4');
    check("manual update of №4: 'restarting'", r4.state === 'restarting');
    status = { ...noMarker, staged: 2, stagedVersion: '0.12', bootResult: 0x0a, bootResultName: 'BACKUP_DIRTY', fromVersion: '0.10', toVersion: '0.12' };
    svc.snapshot();
    await new Promise((r) => setTimeout(r, 30));
    check("BACKUP_DIRTY → back to 'available' (staged again at the next idle)", svc.snapshot().columns.find((c) => c.columnId === 'c4')?.state === 'available', JSON.stringify(svc.snapshot().columns.find((c) => c.columnId === 'c4')));
    status = noMarker;
    targets.push({ columnId: 'c5', columnNumber: 5, info: { board: 3, fwVer: 0x0010, caps: 0xfc9 }, supported: true, idle: true });
    svc.snapshot();
    await tick();
    begin = { ok: false, step: 'begin', error: 'err 20 (ROLLED_BACK)', errCode: FwupErr.ROLLED_BACK };
    const r5 = await svc.update('c5');
    check("the board itself refuses 0.12 at BEGIN (errCode 0x14, the text irrelevant) → 'failed', named, refusal noted", r5.state === 'failed' && /rolled back on it earlier/.test(r5.error ?? '') && r5.refuses === '0.12', JSON.stringify(r5));
    check("…and 0.12 is not offered to №5 again on its own", svc.snapshot().columns.find((c) => c.columnId === 'c5')?.state === 'failed');
    targets.push({ columnId: 'c6', columnNumber: 6, info: { board: 3, fwVer: 0x0010, caps: 0xfc9 }, supported: true, idle: true });
    svc.snapshot();
    await tick();
    begin = { ok: false, step: 'begin', error: 'any text at all', resultCode: Result.ERR_BUSY };
    const r6 = await svc.update('c6');
    check("BEGIN refused with RESULT ERR_BUSY (resultCode 13, decided by the code, not the text) → postponed: 'available'", r6.state === 'available' && r6.error === null, JSON.stringify(r6));
    begin = { ok: true, stagedVersion: '0.12' };
    status = { ...noMarker, rolledBackVersion: '0.12', rolledBackBcd: 0x0012 }; // a board whose record already refuses 0.12
    targets.push({ columnId: 'c7', columnNumber: 7, info: { board: 3, fwVer: 0x0010, caps: 0xfc9 }, supported: true, idle: true });
    svc.snapshot();
    await tick();
    const c7 = svc.snapshot().columns.find((c) => c.columnId === 'c7');
    check("the board's STATUS says it refuses 0.12 → 'none' with refuses 0.12, never 'available' (no BEGIN, no Telegram)", c7?.state === 'none' && c7.refuses === '0.12', JSON.stringify(c7));
    let refusedCode = '';
    try {
      await svc.update('c7');
    } catch (e: any) {
      refusedCode = e?.message ?? String(e);
    }
    check("the manual button on it is refused up front with fw_update_refused_by_board", refusedCode === 'fw_update_refused_by_board', refusedCode);
    status = noMarker;
    rmSync(root, { recursive: true, force: true });
  }

  console.log(`\n${passed} passed, ${failed} failed`);
  if (failed) process.exit(1);
  console.log('ALL CHECKS PASSED');
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
