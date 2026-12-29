# ADR-0001: STM32 dongle — ATTACH behaves exactly like today's `open()` (parity first)

- Status: accepted 2026-09-24 (user approval in session; programme phase 2)
- Deciders: product owner (user), Claude (design)
- Related: `docs/STM32-COM-DRIVER.md`, `../azs-erp-firmware/PROTOCOL.md`, `../azs-erp-firmware/reference-ts/docs/V2-PLAN.md` (I-RECOVERED, I-SALE; archived there 2026-09-24)

## Context

The UZSG-1 pump protocol is moving from the edge process (`Uzsg1PumpActor`, in-process
adapter of `IPumpDriver`) into an STM32 dongle that owns the pump wire. The edge then talks
to the dongle through a proxy adapter (`DonglePumpDriver`) implementing the same
`IPumpDriver` interface, so `columns-bus.service.ts` and its sale / reconcile / shift chain
stay untouched.

A dongle keeps running when the edge process stops (it is USB-powered from the monoblock),
so it *could* keep the fill state machine alive across an edge restart and replay events
the edge missed. That is a genuinely better behaviour than today's, where a restart loses
the FSM and a fill found on the tablo becomes a `recovered` fill that never emits
`completed` and is booked by the 902 wire-gap reconcile instead (invariant I-RECOVERED).

But it also changes what the bus observes after a reconnect: a `completed` for an order the
bus no longer holds, `tick`s for a fill it never staged, a `pumpPrice` cache it did not
seed. Every one of those is a new bus path, and the whole point of the dongle port is to be
verified against today's behaviour with the existing 21-step matrix and the smoke / chaos
suites, step for step.

## Decision

Phase 1 of the dongle protocol defines session semantics as an exact mirror of the
in-process adapter's lifecycle:

1. **ATTACH = today's `open()`.** The dongle constructs a fresh actor: FSM state `unknown`,
   price caches empty (the bus re-seeds them after open, as today), no retained events.
   It runs the same handshake (Test ×3) and reports `CONNECTED` + a state snapshot, or an
   error and stays detached. A fill found on the tablo is derived from the first poll
   exactly as today and follows I-RECOVERED (no `completed`; the 902 reconcile books it).
2. **DETACH, port close and host silence = today's `close()`.** No pump command is sent;
   polling stops; the FSM is discarded. Host silence is 3 s without any complete host frame
   while attached (the proxy sends a keepalive every second, outside its request queue).
   Port close is detected from the CDC control-line state where the OS provides it
   (bench-verify on Windows), with the silence timeout as the backstop either way.
3. **The dongle polls only while attached.** Detached, it is a transparent COM port (the
   Stage-1 behaviour) so 1.x edges keep working unchanged.
4. **`LOST` (pump silent for 6 / 20 polls, same thresholds) = today's `handleTransportLost`
   with cause `silent`.** The dongle emits `LOST` and detaches; the bus's existing reconnect
   loop re-attaches later. USB unplug is seen by the OS on the host, exactly as today.
5. **Event ordering is preserved**: events raised during a request (`tick`, `completed`,
   `orderVoid`) are sent before that request's response, mirroring the actor emitting
   synchronously before its promise resolves; `tick` precedes `completed`; `completed`
   is emitted exactly once per fill (I-SALE).

Session continuity across edge restarts (dongle keeps the FSM, replays unacknowledged
`completed` events with sequence numbers) is **deferred** to a later, opt-in capability
bit. It must not be enabled until the parity matrix is green and the bus has an explicit
path for a completion without a staged order.

## Consequences

- The dongle build can be verified 1:1 against today's edge: same matrix, same suites, same
  log lines (as message ids), same bus.
- No new bus code paths in phase 1; `DonglePumpDriver` is a pure proxy.
- An edge restart mid-fill still relies on the recovered-fill + 902 reconcile net, as today.
- The protocol reserves a capability bit and an event sequence counter so continuity can be
  added later without a wire-format break.
- Future architecture reviews should not re-propose "keep the session alive in the dongle"
  as a phase-1 change; this ADR records why it was deferred.
