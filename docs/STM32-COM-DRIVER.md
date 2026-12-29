# STM32 COM DRIVER — UZSG-1 pump dongle, Stage 1 "transparent COM"

Status: **bench-proven 2026-09-23** on a real UZSG-1 pump. Firmware **v0.01b**
(Stage 1). Firmware **0.02** (dual-mode: this passthrough + the in-dongle actor behind
`PROTOCOL.md` v1.0) is built and host-tested 2026-09-24, **not yet flashed** — see the
status note before §9. Source: sibling repo folder `../azs-erp-firmware/boards/f103/`
(moved out of this repo on 2026-09-23 so the firmware gets its own history; a rebuild
there reproduced the shipped v0.01b byte-for-byte — see §9 for the rollback binaries;
the chip-independent protocol code lives in `../azs-erp-firmware/common/`).

The dongle is an STM32F103C8T6 board that **replaces the MA112 / FT232RL USB↔COM
adapter**. To the monoblock it is an ordinary COM port ("USB Serial Device (COMx)",
Windows in-box `usbser` driver, no INF). To the pump it is the К ПК half-duplex
link on USART1. It forwards bytes both ways and **strips the half-duplex echo**, so
the edge sees exactly what the production MA112 delivers (23-byte replies). No pump
protocol logic lives in the dongle yet — the edge's own UZSG-1 driver is unchanged
and needed. Stage 2–4 (line diagnostics, hardware key, FSM in firmware) are planned,
see §11.

---

## 1. Qisqa yo'riqnoma (operator uchun, o'zbekcha)

1. Dongle USB → monoblok. Windows "USB Serial Device (COMx)" deb tanidi, drayver kerak emas.
2. Nasos kabeli (6P4C, 4 sim) → plata pinlari: **qora → PA9, qizil → PA10, yashil → 5V, sariq → GND** (§4).
3. Edge'da kolonka → COM tanlash → shu COMx → "Ulanish test" → 902 chiqadi → saqlash.
4. Boshqa hech narsa o'zgarmaydi. Echo bostirish dongle ichida, edge'ga echo fix kerak emas.
5. LED: 1 Hz = host tanidi; har baytda qisqa yonish; 5 Hz = USB tanimagan; juda tez = xato (reset qiling).

---

## 2. Hardware

| Item | Value |
|---|---|
| MCU | STM32F103C8T6, Cortex-M3 72 MHz, USB FS device, USART1 |
| Boards used | (a) clone "Плата отладки" from electron.uz: Device ID 0x410, **128 KB** flash, **UID all zeros** → USB serial falls back to `F103PROTO001`; (b) second board: 64 KB flash, real UID `0671FF37 3634574E 431E2BF4` → USB serial `49902B2B3634` (derived, see §6.4) |
| Crystal | 8 MHz (confirmed: USB 48 MHz = 8 × 9 / 1.5 enumerates) |
| USB D+ pull-up | fixed on the board (enumerated with no software pull-up control) |
| Programmer | ST-Link V2 clone, FW V2J37S7, SWD: 3V3 / SWDIO(PA13) / SWCLK(PA14) / GND. **Power rule:** never feed 3V3 from the ST-Link while the board's own USB is plugged — remove the 3V3 wire first |
| Pump side | UZSG-1 v2.0 PSU board, К ПК 6-pin: 1 TXD, 2 RXD, 3 +5V, 6 GND. Single-wire half-duplex → every byte we send is echoed back |
| USB identity | VID `0x0483` PID `0x5740` (ST demo pair — prototype only), bcdDevice = firmware version (`REV_0001` = 0.01), strings "AZS ERP" / "UZSG-1 Pump Dongle (F103)" |

## 3. Electrical facts measured on the bench

- **Pin 3 (+5V) carries NO voltage from the pump** (multimeter, PSU on, cable
  unplugged from the adapter: 0 V, only kΩ between pins). The adapter must supply
  +5 V to pin 3 — the FT232RL did (VCC), the dongle does from its `5V` pin (USB VBUS).
  Never connect two 5 V sources to pin 3.
- **TX at 3.3 V push-pull is accepted** by the pump's TXD input (100 % replies).
  Open-drain + 4.7 kΩ pull-up to the 5 V rail is available as a compile-time
  alternative (`PUMP_TX_OPEN_DRAIN 1` in `Inc/usbd_cdc_if.h`) for true 5 V logic.
- PA9/PA10 are 5 V-tolerant (FT) pins: the pump's 5 V RXD goes straight into PA10.
- The echo path is generated on the pump board and dies ~0.8 s after the PSU is
  switched off (earlier bench, FT232RL run).

## 4. Wiring

| Cable colour (user's cord) | К ПК pin | Signal | Blue Pill / F103 board pin |
|---|---|---|---|
| ⚫ black | 1 | TXD (adapter → pump) | **PA9** (USART1_TX) |
| 🔴 red | 2 | RXD (pump → adapter) | **PA10** (USART1_RX) |
| 🟢 green | 3 | +5 V (adapter supplies) | **5V** |
| 🟡 yellow | 6 | GND | **GND** |

The colours are those of the cord the FT232RL was tested with (black went to the
FT232RL TX pin, red to RX). Verify with continuity on a new cord.

## 5. Toolchain (this laptop, Windows 11, Git Bash)

| Tool | Path |
|---|---|
| GCC (from STM32CubeIDE 2.2.0) | `C:/ST/STM32CubeIDE_2.2.0/STM32CubeIDE/plugins/com.st.stm32cube.ide.mcu.externaltools.gnu-tools-for-stm32.14.3.rel1.win32_1.0.100.202602081740/tools/bin` (arm-none-eabi-gcc 14.3) |
| STM32CubeProgrammer CLI | `C:/Program Files/STMicroelectronics/STM32Cube/STM32CubeProgrammer/bin/STM32_Programmer_CLI.exe` (v2.23.0) |
| Vendor sources | STM32CubeF1 **v1.8.7** (GitHub STMicroelectronics/STM32CubeF1, sparse clone + submodules `stm32f1xx_hal_driver` v1.1.10, `cmsis_device_f1`, `STM32_USB_Device_Library`) — copied into `Drivers/` and `Middlewares/` |

CubeIDE 2.2.0's wizard offered no "STM32Cube" (CubeMX) project type on this
machine (only "Empty"), so the project is hand-assembled: CubeIDE-generated
`Startup/startup_stm32f103c8tx.s` + `STM32F103C8TX_FLASH.ld` (64 K/20 K), vendor
HAL/USB sources, our `Src/` + `Inc/`, and a bash build. The `.cproject` is the
Empty template — **build with `build.sh`, not from the IDE**.

```bash
cd ../azs-erp-firmware/boards/f103        # sibling of the azs-erp checkout
./build.sh            # → build/uzsg-dongle-f103.{elf,bin,hex,map}, prints sizes, runs the vector guard
./flash.sh            # SWD, write + verify + reset  (./flash.sh UR = connect under reset, needs NRST)
# is it running? (SWD attach without reset; uwTick address from the .map)
"$CLI" -c port=SWD mode=hotplug -r32 0x<uwTick addr> 4     # read twice, value must grow
```

Sizes (v0.01b): flash 15 324 B (23 % of 64 K), RAM 5 368 B (26 % of 20 K), 0 warnings.

## 6. Firmware design (what the code does)

Files: `Src/main.c` (clock, LED, USB start, watchdog), `Src/usbd_cdc_if.c` (the
bridge — the only interesting file), `Src/usbd_conf.c` (USB peripheral glue, from
ST's F1 CDC example, no disconnect GPIO), `Src/usbd_desc.c` (descriptors, serial),
`Src/stm32f1xx_hal_msp.c` (USART1 pins/NVIC), `Src/stm32f1xx_it.c`,
`Inc/stm32f1xx_hal_conf.h` (HAL modules: CORTEX, DMA, FLASH, GPIO, PCD, RCC, UART).

### 6.1 Data path
- Host → pump: each CDC OUT packet (≤ 64 B) is appended to a 256 B TX ring; the
  USART **TXE interrupt** drains it. The OUT endpoint is re-armed immediately while
  the ring can take another full packet, otherwise from the main loop (back-pressure).
- Pump → host: **RXNE interrupt** stores bytes in a 512 B ring; the main loop ships
  ≤ 64 B per IN packet (the class sends the ZLP automatically on exact multiples).
- Line coding from the host (baud/parity/stop) is applied to USART1; unsupported
  baud falls back to 9600. DTR/RTS are ignored.

### 6.2 Echo suppression (why 23 B, not 46 B)
Every byte we transmit is queued as *expected echo*. An RX byte equal to the queue
head is dropped. The echo is contiguous and precedes the pump's reply, so the **first
mismatch** or a **20 ms gap** cancels the whole expectation — a stale expectation can
never swallow a real reply byte later. Verified: 105/105 replies exactly 23 B,
`echoes 0`, `stray 0` (§8).

### 6.3 Robustness decisions (each one was a real bug or a review finding)
- **Register-level USART, no `HAL_UART_IRQHandler`.** HAL `Transmit_IT`/`Receive_IT`
  share a non-atomic `__HAL_LOCK`; with `Transmit_IT` called from the USB ISR and the
  higher-priority USART ISR re-arming `Receive_IT`, the HAL returns `HAL_BUSY` and
  reception silently stops (deaf bridge, ~0.1 %/packet). ST's own example has it.
- **USB stack only in USB context or under `USB_CRITICAL_BEGIN/END`** (USB IRQ
  masked): F1 endpoint registers are read-modify-write with toggle bits.
- **UART errors** (FE/NE/ORE/PE — PSU switching, cable plug) are cleared by the
  SR→DR read and counted; reception never stops. A byte with a framing error is still
  delivered (like a USB-UART adapter).
- **RX pull-up** on PA10: an unplugged cable reads idle, no garbage bytes.
- **IWDG watchdog 1 s**, fed by the main loop; frozen while halted under the debugger
  (`DBGMCU_CR_DBG_IWDG_STOP`). A hang → reset → re-enumeration → the edge reports
  "COM port lost" and reconnects.
- **USB re-enumeration pulse**: D+ (PA12) pulled low 10 ms at boot so a firmware
  reset is seen as a fresh attach despite the fixed pull-up.
- **LED semantics**: traffic flash 60 ms; 1 Hz when configured **or suspended after
  configured** (Windows selective-suspends an idle CDC device — not a fault); 5 Hz
  when never configured; very fast in `Error_Handler`.
- Vector-name guard in `build.sh`: the CubeIDE startup names the USB vector
  `USB_LP_CAN_RX0_IRQHandler` (no "1"), unlike the CMSIS enum `USB_LP_CAN1_RX0_IRQn`;
  a mismatched handler is silently gc'd and the IRQ lands in `Default_Handler` (this
  hung the first flash). The build fails if any of the 5 handlers is not linked.

### 6.4 USB serial number
Precedence (fw 0.03, `USBD_SerialAscii` in `Src/usbd_desc.c`): **provisioned record →
UID-derived → fixed fallback**. The same 12 characters are the USB `iSerialNumber` AND
the dongle protocol's INFO.uid (what the edge logs as `UZSG dongle <serial>`).
- **Provisioned** (production): `flash.sh` writes a 20-byte record (`"UZSN"` + 12 chars
  `[A-Z0-9]` + XOR check seeded 0xA5 + 3×0xFF) into the last 1 KB flash page
  `0x0800FC00`, which the linker keeps out of the image (`FLASH LENGTH = 63K`, same
  address on 64 KB and 128 KB dies). Parser + check byte: `common/uz_provision.[ch]`
  (host-tested, 9 checks). The script reads the page first: a board that already
  carries a serial **keeps it** on every re-flash (flash.sh never erases the whole chip);
  a blank board gets an **AUTO serial** `AZS` + 7 chars base36(unix seconds) + 2 random
  chars (e.g. `AZS0TLV2EI3W`: time-ordered, never repeating, unique per board); an
  explicit 12-char serial can be given as the 2nd argument (`FORCE=1` to overwrite an
  existing one or to re-book a serial already in the log — the same board after UNLOCK).
  `boards/f103/serials.csv` is an append-only audit log: `date,serial,action,rdp,note`
  with actions `provision | reflash | protect | unlock`.

#### Flashing-station procedure (production) — `boards/f103/flash.sh`
```
./flash.sh                      dev board: firmware; keeps its serial (AUTO if blank)
PROTECT=1 ./flash.sh            production: firmware → serial → both verified → RDP level 1 → reset
UNLOCK=1 FORCE=1 ./flash.sh normal <old serial>
                                protected board update, BOOT0=1 + power-cycle first: RDP →
                                level 0 (the chip MASS-ERASES itself), firmware + the SAME serial
                                again (add PROTECT=1 to re-lock); BOOT0=0 afterwards
```
RDP is set **last** because nothing is readable afterwards; the script confirms level 1 via
`-ob displ`, refuses to touch a protected board without `UNLOCK=1`, and refuses a re-booked
serial **before** the destructive unlock. F103 option byte (CubeProgrammer DB 0x410):
`RDP=0xA5` level 0, `RDP=0xBB` level 1 (any value but 0xA5). Level 1 blocks flash read AND
write over SWD/bootloader and takes effect at the reset / power cycle; F1 has no level 2
(permanent) — that is the F411 item in §10. The reset step runs on its own: clone dies
report "Error code 19" there although every write verified — replug USB and the board
boots. On F1 clones the CLI reports a FALSE failure on `-ob RDP=0xA5` (`Expected value for
STM32F1 Option Byte "rdp": 0xA5, found: 0x1`) although the erase + unprotect took effect: the
script judges by re-reading the RDP state, and still stops if the board really stays at level 1.
Dry-run harness for all paths (fake CLI): scratchpad `dry/stub-cli.sh`, 11 scenarios
2026-09-24 (AUTO, keep, FORCE, PROTECT, refuse-when-protected, UNLOCK, reset-fail, damaged record),
plus the clone / genuine die paths below; 5 more after the evening change (clone PROTECT,
false-fail UNLOCK, genuine PROTECT, AUTO provision, true-fail UNLOCK stops).

Guards:
- **Clone die** — the script reads the 96-bit UID (`-r32 0x1FFFF7E8 12`) and the flash size
  (`-r16 0x1FFFF7E0 2`) first. All-zero UID = clone die (our bench "Плата отладки": UID 0,
  128 KB on a "C8"). Since 2026-09-24 (owner decision: every shipped board is protected)
  `PROTECT=1` proceeds on a clone with a warning: on this model RDP level 1 was bench-verified
  to refuse every SWD read and the debug-port lock engaged (evening results below). A clone
  carries no vendor guarantee against lab-grade attacks. Genuine ST: real UID, 64 KB on a C8.
- **Debug port** — RDP level 1 blocks flash access but leaves SWD/JTAG attachable: an attacker
  can halt the core, dump SRAM (the rings hold the last pump frames) and single-step. From
  fw 0.03 the firmware disables the whole SWJ port at boot **when it sees RDPRT set**
  (`main.c DebugPort_LockIfProtected`); dev boards (level 0) keep the port. A protected board
  is therefore re-flashed with **BOOT0=1**: power-cycle, the system loader boots instead of the
  firmware, SWD stays open, then `UNLOCK=1 FORCE=1 ./flash.sh normal <serial>`; BOOT0=0 after.
  `UR` (connect under reset) is an alternative only with an ST-Link whose RST output drives
  NRST. The lock is not persistent (AFIO_MAPR resets): the firmware sets it on every boot.
  Honest limit: F1 has no RDP level 2; permanent protection is the F411 item in §10.
- **Recovery = BOOT0, no NRST preflight** — the preflight that required a pin reset
  (`RCC_CSR.PINRSTF` after connect-under-reset) was removed on 2026-09-24: the bench ST-Link
  clones never drive NRST, and BOOT0 recovery does not need it (proven below).
- **Debugger-free boot** — under level 1 the firmware does NOT run while a debugger is attached
  at boot (PM0075: apply a POR without the debugger). After `PROTECT=1`, disconnect the ST-Link
  and power-cycle the board; only then does the debug-port lock engage.

Bench experiment 2026-09-24 (clone `AZS0TLV45IRI`, manual CLI; `PROTECT` was still refused on
clones at the time): `-ob RDP=0xBB` → `RDP : Enabled`; flash and serial-page reads under reset →
`failed to read the requested memory content`; after a debugger-free boot `mode=normal` →
`No STM32 target found` (lock engaged); `mode=UR` → also no target: the NRST wire was not
effective (the CLI had only ever done software resets) → board reachable again only via the
NRST fix or BOOT0=1 (system bootloader boots, firmware does not, SWD stays open, then
`-ob RDP=0xA5` mass-erases). Both the RDP1 and the debug-port lock therefore work on this
clone die at the basic level; lab-grade attacks remain out of scope for F1.
Root cause of the dead NRST, proven on a second fresh clone with pin R wired: the board's own
RESET button set `RCC_CSR.PINRSTF`, `mode=UR reset=HWrst` never did → **the bench ST-Link V2
clone has a non-functional RST output**. BOOT0 recovery makes a genuine ST-Link optional (it
would only save the jumper step). Second clone provisioned the same day: `AZS0TLV77OIY`
(fw 0.03, no RDP).

Evening 2026-09-24, clone #3 `AZS0TLVA91YN` (owner decision: maximum = RDP1 + debug lock on
every shipped board, clones included). RDP1 → full-flash, hotplug and serial-page reads all
refused, 0 bytes; after a debugger-free boot the chip is invisible over SWD (normal / hotplug /
UR / 100 kHz → `No STM32 target found`); USB enumeration exposes only VID:PID and the serial,
and the pump protocol never crosses USB (it runs inside the dongle). BOOT0=1 recovery → mass
erase → re-provision with the same serial; Windows kept COM14 (bound to the serial). Final run
through the fixed script at 18:16: `UNLOCK=1 PROTECT=1 FORCE=1 ./flash.sh normal AZS0TLVA91YN`
→ exit 0; serials.csv unlock / provision / protect. The protected board then ran the real
pump: ERP and pult fills, pause/resume, price pushes 7800 and 8100 (`code=05 OK`), 902
continuous 1406.72 → 1412.90.
- **UID-derived** (genuine dies): 12 hex chars from the 96-bit UID as in ST's example
  (`hex8(UID0+UID2) + hex4(UID1)`), e.g. `49902B2B3634`.
- **Fallback** `F103PROTO001`: clone dies whose UID reads all zeros and that carry no
  record. Windows keys COM ports by VID/PID/serial, so two such boards on one PC are ONE
  device to it (bench 2026-09-24: two different clones both came up as COM10) — never put
  two unprovisioned clones on one station. MA112 cables report no serial at all, so
  Windows keys them by hub port instead (COM4 / COM9 / COM5 on the bench PC).

### 6.5 Diagnostics available now
`volatile CdcBridgeStats BridgeStats` (fromHost, uartRx, echoDropped, echoTimeouts,
toHost, uartErr, ringOverflow, txDropped) — readable over SWD while running:
address from `build/*.map` (`grep BridgeStats`), then
`STM32_Programmer_CLI -c port=SWD mode=hotplug -r32 <addr> 32`. Invariants:
`echoDropped == fromHost`, `toHost == uartRx − echoDropped`, `uartErr/ringOverflow/txDropped == 0`.

## 7. Using it with the edge / dev backend
Nothing to configure: pick the dongle's COMx for the column. Gotcha seen on the
bench: the dev backend's `resolveComPort` auto-detect **grabs a newly appeared COM**
for a column whose configured port is absent and rewrites `comPort` in the DB (the
"Access denied" when a bench script tried to open COM11). Stop the dev backend or
set the column to "ulanmagan" before bench scripts, and check the column's `comPort`
afterwards.

## 8. Bench results (2026-09-23, board (b), COM11, pump idle, PSU on)

| Test | Result |
|---|---|
| Enumeration | `USB\VID_0483&PID_5740\49902B2B3634`, "USB Serial Device (COM11)", `REV_0001`, status OK |
| CDC sanity (no pump) | open @9600 OK, write OK, 0 B, device stays enumerated |
| `link-probe2.js COM11` 60 s | **105/105 REPLY**, every reply **23 B**, echoes 0, stray 0, `code 05`, price 007100; registers 10/11/12/13/14/19 read OK (902 = 1393.76 L) |
| `serial-soak.ts COM11 new` (real `SerialDriver`, 100 polls) | 98 Test ok + 2 × 902 ok, echoAsReply 0, CRC 0, timeout 0, partial 0; latency min/avg/p50/p99/max = **55/57/57/59/59 ms** |
| Reference MA112 (same pump, earlier) | 1000 polls, 0 errors, latency avg 63 / p99 65 ms |

Conclusion: transparent to the edge, slightly lower latency than MA112.

Not yet done: a real fill through the edge; the 21-step command matrix
(`command-matrix.ts COM11`) diffed against the MA112 signature; SWD readback of
`BridgeStats` after a run (ST-Link was unplugged at that moment).

> **Programme status (2026-09-24):** phase 1 (edge seam: `createPumpDriver` factory,
> probes through a temporary driver, dead v1 removed) is done and bench-verified through
> this dongle; phase 2 contract is `../azs-erp-firmware/PROTOCOL.md` (edge ↔ dongle
> messages) plus `docs/adr/0001-dongle-attach-parity-first.md` (session semantics).
> **Phase 3 (2026-09-24):** edge proxy `pump/dongle/` (`DonglePumpDriver`, frame codec,
> host texts, serial/fake links) + TS reference dongle + factory auto-detection (USB
> VID/PID 0483:5740 + HELLO), `test/pump-dongle-smoke.ts` 87/87 (proxy ≡ in-process actor).
> **Phase 4 (2026-09-24):** C port in `../azs-erp-firmware/common/` (wire, link, FSM,
> counters, actor, A5 framing, session) + dual-lane `boards/f103` firmware **0.02**
> (28 564 B flash, 7 624 B RAM); MSVC host tests `test/host/build.cmd` 125/125 against a
> scripted pump. **Phase 5 (2026-09-24):** TS↔C parity — the C core built as a host
> process (`test/host/build/vdongle.exe`, two TCP lanes) with the TypeScript pump simulator
> bridged to its UART lane; `backend/test/pump-dongle-cparity.ts` runs the edge's parity
> scenario against it: 77/77 ×3 — every deterministic checkpoint deep-equal to the
> in-process actor, every LOG id renders the actor's exact text template at the same level,
> INFO/GET_STATS clean (0 bad frames, 0 drops, 0 auto-detach). The shared scenario lives in
> `backend/test/pump-dongle-harness.ts` (smoke 87/87 still passes). **Not yet flashed /
> bench-tested.** Once 0.02 is flashed, the dev backend picks the dongle adapter for COM11
> automatically (HELLO answers) — the in-process adapter is still reachable through the
> passthrough lane for 1.x edges. On-MCU SIM_STATUS vector replay is deferred: the host build
> compiles the same `common/` sources, so the bench is the remaining arch/compiler check.

## 9. Binaries (rollback points), `../azs-erp-firmware/boards/f103/dist/`

| File | SHA-256 | Notes |
|---|---|---|
| `uzsg-dongle-f103-v0.04-buttonmode-20260925.bin` | `04e551e1…84fec270` | 0.03 + PROTOCOL.md **v1.1**: `SET_BUTTON_MODE` (0x1D, the pult's 111/222/333 — Kolonkalar «Blok holati»), button mode in snapshot flag bits 6–7, cap bit 6, errId 31, LOG 37; 29 296 B, host-tested 155/155; **not bench-flashed yet** — the ERP gates the chip on the capability, so 0.03 boards keep working with the chip disabled ("firmware 0.04 kerak") |
| `uzsg-dongle-f103-v0.03-provserial-20260924.bin` | `6c2582da…594cf671` | 0.02 + provisioned USB serial from the last flash page + debug-port lock under RDP1 (§6.4); 28 732 B, host-tested 134/134; **bench-flashed 2026-09-24 14:39 on the clone via `flash.sh`** (AUTO serial `AZS0TLV45IRI`, record read back byte-exact, Windows enumerated `USB\VID_0483&PID_5740\AZS0TLV45IRI` as COM12, the edge auto-adopted COM10 → COM12 and ATTACHed at 14:40:53: `UZSG dongle AZS0TLV45IRI fw 0.03`). `PROTECT=1` still to be exercised on the genuine board |
| `uzsg-dongle-f103-v0.02-dualmode-20260924.bin` | `4f674ce9…46dc3f3a` | dual-mode (passthrough + in-dongle actor, PROTOCOL v1.0); **bench-proven 2026-09-24 on COM10** (real ERP + pult fills, RJ11/PSU outage, shift close) |
| `uzsg-dongle-f103-v0.01b-stage1-txpp-20260923.bin` | `692b0237…6e7aff992` | **current on the bench board**, push-pull TX, LED suspend fix, watchdog, HAL-free UART |
| `uzsg-dongle-f103-v0.01-stage1-txpp-20260923.bin` | `48018e33…95bed43bb` | same without the LED suspend fix |
| `uzsg-dongle-f103-stage1-passthrough-txpp-20260923.bin` | `4daa4a54…42e59ee1f` | HAL-IT UART variant (has the lock race, do not ship) |
| `uzsg-dongle-f103-stage1-passthrough-20260923.bin` | `e8c3c542…f1124552ec2` | first build, open-drain TX (needs the 4.7 kΩ pull-up) |

Flash any of them: `STM32_Programmer_CLI -c port=SWD mode=normal -w <file> 0x08000000 -v -rst`.
From 0.03 on, provision the board's serial in the same go: `./flash.sh normal <SERIAL>` (§6.4).

## 10. Known limitations / open items
1. VID/PID are ST's demo pair (prototype). The clone-serial collision is closed by the
   provisioned serial (§6.4, fw 0.03); boards still on 0.02 must not share a station.
2. F103 offers only RDP level 1 — applied at the flashing station (`PROTECT=1`, §6.4) and
   backed by the boot-time debug-port lock; permanent level 2 needs F411 or newer. Published
   lab attacks on F1 level 1 exist, so level 1 stops "anyone with an ST-Link", not a determined
   lab. Clone dies (UID 0) are protected too since 2026-09-24 (owner decision, bench-verified),
   with no vendor guarantee.
   Not protectable by any firmware: the RJ11 pump wire carries UZSG-1 in the clear (a serial
   sniffer on the cable sees every command); the dongle protects OUR implementation, not the
   vendor protocol's existence. The edge does not (yet) authenticate the dongle (signed HELLO
   = phase 8), and the A5 host protocol is unauthenticated (PROTOCOL.md stays private).
3. LED pin of board (b) unknown (Blue Pill PC13 assumed); cosmetic.
4. Fault handlers spin silently (watchdog resets, cause not recorded).
5. `.cproject` not wired to the real sources — `build.sh` only.
6. The pump's TXD input accepting 3.3 V was proven on one pump; keep the open-drain
   variant ready.
7. Passthrough mode exposes the pump protocol on the COM port by design — it is a
   plain adapter. IP protection only starts at Stage 3/4.

## 11. Road map (agreed 2026-09-23)
1. **Stage 1 — transparent COM** (this document): done.
2. **Stage 2 — smart adapter**: framing/CRC awareness + line diagnostics (pin 3 sense
   is moot — the pump supplies no 5 V; use RX activity / echo presence instead) → USB /
   RJ11 / PSU alerts.
3. **Stage 3 — hardware key**: secret in the dongle, nonce challenge-response with the
   edge; RDP on; ERP refuses to drive pumps without a genuine dongle.
4. **Stage 4 — FSM in firmware**: port `pump/uzsg1/*` to C (pure FSM `uzsg1-session.ts`
   1:1, integer ml/cl/tiyin arithmetic with a TS↔C parity table), edge↔dongle binary
   protocol derived from `IPumpDriver` + `pump-events.ts`, `DonglePumpDriver` in the
   edge, route the two raw-wire spots in `columns-bus.service.ts` (Ulanish test,
   hard-reset Sbros) through the driver, then prune `pump/`, `protocol/`,
   `serial-driver`, simulator, `uzsg1-driver.ts` (dead code) and the native addon from
   the **dongle build** (not from git — cloud and the 1.x line still need them).
   Legacy 1.x vs dongle 2.x served by an OTA channel split on `current_version` in
   the admin update route (must exist **before** any 2.x is published).

## 12. Bench tooling (scratchpad, throwaway)
`link-probe2.js COMx [recordS] [waitS]` (read-only recorder: cmd '4' polls + counter
snapshots + `SerialPort.list()` + port events; stop file `link-probe2.stop`),
`link-analyze2.js`, `hold-test.js` (port-closed buffering test), `serial-soak.ts COMx
old|new [N]` (real `SerialDriver`, latency), `actor-live.ts`, `command-matrix.ts COMx
old|new [addr] [delayMs] [sigFile]`. Run TS ones as
`NODE_PATH=<repo>/node_modules <repo>/node_modules/.bin/ts-node -T -O '{"module":"commonjs","moduleResolution":"node","esModuleInterop":true,"experimentalDecorators":true,"emitDecoratorMetadata":true}' <script>`.
Note: stopping a background bash task does not kill its node child on Windows — check
`Get-CimInstance Win32_Process` and stop the PID, or the COM stays "Access denied".

## 2026-09-24 — protocol removed from the edge repo (branch `stm32`)

The UZSG-1 wire protocol now exists ONLY in the dongle firmware. Removed from
azs-erp: `protocol/` (codec front + TS fallback), `pump/uzsg1/` (in-process
actor, FSM, wire, counters, reference dongle), `serial/serial-driver.ts`,
`serial/simulator-serial-driver.ts`, `backend/native/uzsg1/` (C++ codec), the
protocol tests, `pump/V2-PLAN.md`, `protokol/UZSG1-PROTOCOL-FULL.md` and
`protokol/TRK-COMMANDS.md`. All of it is archived byte for byte in
`../azs-erp-firmware/reference-ts/` — the frozen TypeScript reference the C core
was verified against. The factory now fails closed on a non-dongle port; demo
tenants use the new `pump/sim/SimulatedPumpDriver` (implements IPumpDriver
directly, no wire knowledge). `npm run build:exe` is the only build: no prune
step, no native asset.

Bench 2026-09-24 (fresh clone board, COM10, fw 0.02 flashed over ST-Link and
read back byte for byte): HELLO 6 ms; ATTACH + `test()` + `readCounters()`
against the real pump through the C core returned exactly what the former TS
actor returned over the transparent lane (05 / 1398.32 / 1398 / 4.56 / 1600);
DETACH handed the port back to transparent mode.

### 2026-09-24 (afternoon) — edge hardening after the bench (branch `stm32`)

- **Port ownership (F1).** `ColumnsBusService.resolveComPort` auto-adopts a port only when the
  configured one is absent and exactly ONE unclaimed adapter-style port exists. "Unclaimed" now
  excludes ports **configured for any other active column**, not just ports of currently
  connected drivers. Motivation (bench 11:01): during a PSU outage the dev DB's junk columns
  5–12 (other fillials) took turns adopting column 1's COM10 every 1.8 s; when the pump came
  back, column 8 ATTACHed to column 1's pump and the DB was rewritten (`comPort updated COM8 →
  COM10`). The same function on master did the same on 2026-09-22 (5 rewrites; columns 5/6/8/11/12
  connected to the real pump). The function was byte-identical on both branches before this
  change → cherry-pick to master before adapters are swapped in the fleet.
- **Factory rejections are logged (F1b).** `createPumpDriver` runs before `openColumn`'s
  try/catch, so a rejected port (absent / busy / not a dongle / no HELLO) used to escape silently
  (the sweep swallows it). It now goes through the same bookkeeping as an `open()` failure:
  `connected:false` + one `column N (COMx) not connected: <reason>` line per column.
- **Dongle identity on the column.** After a successful open the bus records the HELLO
  `uid` + firmware into the new nullable `fuel_columns.dongleSerial` / `dongleFirmware`
  (edge-local, never synced); the Columns page shows `fw 0.03 · AZS0TLV45IRI` under the port and
  the connection test toast appends `· fw 0.03`. These are the USB dongle's; the older
  `serialNumber` / `firmwareVersion` stay the PUMP board's manual sticker data (the UZSG-1 wire
  protocol has no serial/version command — protocol spec §7A note, entity comment).
- Bench state after the day: dev DB junk columns 5–12 deactivated by SQL; bench dongle = the
  clone re-provisioned to `AZS0TLV45IRI` on COM12 (fw 0.03); column 1 re-adopted COM10 → COM12
  automatically (14:40:53) and again after each dev-watch restart.

### 2026-09-25 — «Blok holati» (pult 111/222/333) through the dongle (branch `stm32`, fw 0.04)

Master's 019cb33 (`feat(columns): pump button lock 111/222/333`) ported to the dongle path —
the protocol stays in the firmware, the edge only gains a proxy call:

- **Firmware** (`../azs-erp-firmware`, PROTOCOL.md v1.1, fw 0.04): `SET_BUTTON_MODE` (0x1D,
  payload `mode u8` 1 enable / 2 disable / 3 block) runs the master actor's sequence verbatim in
  `common/pump_actor.c` (`uz_actor_set_button_mode`): FSM idle + fresh Test 05 → Ostanov → Sbros
  (03 → refuse) → cmd '8' magic 000016/17/18, Volume 000003 → Test; every frame after the check
  waits 2 s. The mode is latched from every code-05 poll reply's Err[0] and carried in snapshot
  flag bits 6–7; capability bit 6 `BUTTON_MODE`; errId 31 `NOT_IDLE`; LOG 37. Host tests 155/155
  (C8 pins the command order `Test, Ostanov, Sbros, '8', Test`, the magic/Volume bytes, the
  idle-only refusal with no write, the read-back, the snapshot bits, LOST clearing the latch).
- **Edge** (`pump/dongle/*`, `pump/sim/*`): `IPumpDriver` gains `buttonMode`, `buttonModeSupported`,
  `cleanIdle` (PROTOCOL.md §14 rule 8 — the one documented use of `fsmKind`) and
  `setButtonMode()`; `DonglePumpDriver` proxies the request and reads the bits;
  `SimulatedPumpDriver` latches the mode for demo tenants. Bus / controller / DTO / Columns page /
  i18n are master's, plus firmware gating: a dongle without cap bit 6 (fw 0.03) shows the chip
  muted with «Plata firmware'i 0.03 — 0.04 kerak» and `POST` answers `dongle_firmware_outdated`.
  No pump wire vocabulary (magics, Err bytes) exists in the edge — grep-clean.
- **Verification**: backend/frontend tsc 0, `test/pump-sim-smoke.ts` 49/49, new
  `test/dongle-frame-smoke.ts` (request bytes with an independent CRC, snapshot bits, ids, texts),
  `test/resolve-port-smoke.ts` 15/15, vite build, i18n 885/885. **Bench pending**: flash 0.04 on
  an open board (`./flash.sh`), ATTACH, 111/222/333 on the real pump; a 0.03 board must show the
  muted chip. Protected boards (A91YN, MZPHC) and the locked 45IRI go through SHIP.md §5.

