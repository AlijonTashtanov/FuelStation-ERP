# AZS Station Serial-Bridge Agent

Runs on each station's monoblock (the Windows machine the USB↔COM pump adapter
is plugged into) and tunnels the local serial port to the cloud backend over an
**outbound** WebSocket — no public IP, port-forwarding, or inbound firewall rule
needed.

```
[pump] ──USB/COM── [monoblock: AGENT] ──WSS(outbound)──▶ [azs.uz backend] ──HTTPS──▶ [browser]
```

The cloud runs the full UZSG-1 protocol; the agent is a thin serial pipe.

## Setup (on the station's Windows 10 machine)

1. Install Node.js 18+.
2. Copy this `agent/` folder to the machine.
3. `cp .env.example .env` and edit:
   - `CLOUD_URL` — e.g. `https://azs.uz`
   - `STATION_ID` — unique per station, must match `column.stationId` in the cloud
   - `STATION_TOKEN` — must equal `AGENT_SHARED_SECRET` on the cloud backend
4. `npm install` (builds the `serialport` native binding for this machine)
5. `npm start` — or run under PM2 / a Windows service for auto-start.

## Cloud side

- Set `AGENT_SHARED_SECRET=<same secret>` in the backend `.env`.
- For each pump column, set its `stationId` (in the Columns UI / DB) to this
  agent's `STATION_ID`. Columns with no `stationId` stay local to the backend
  host (single-monoblock mode).

## How it works

- Connects to `CLOUD_URL` path `/api/agent`, authenticating with
  `{ stationId, token }`.
- Answers `rpc` calls: `list-ports`, `open`, `request`, `close`.
- Emits `port-closed` when a local port dies (USB unplug) so the cloud
  reconnects and re-detects the device node.
- Auto-reconnects if the link drops; an in-progress fill keeps running on the
  pump and is reconciled by the backend's lost-fill check on the next Sbros.
