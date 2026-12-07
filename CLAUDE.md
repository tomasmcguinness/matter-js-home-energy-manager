# CLAUDE.md

## Project: Home Energy Manager on matter.js

This is a Node.js/TypeScript port of the ESP32-P4 HEMS (`matter-esp32-home-energy-manager`). It logs power at the grid connection and per circuit, learns consumption and per-appliance usage profiles, predicts the next day's surplus solar, and schedules appliances into that surplus. See README.md for how to run it.

**Parity with the firmware is the goal.** REST paths, JSON shapes, units and algorithms match the firmware, so the shared React UI works against either. When changing behaviour, decide whether the firmware should change too.

### Commands

- `npm run build`: build the UI, then the server.
- `npm start`: run the server.
- `npm run dev` / `npm run dev:ui`: watch mode.
- `npm test`: vitest, in `server/test`, with TZ pinned to Europe/London.
- `npm run typecheck -w server`
- `npm run fake-meter`: simulated Matter meter for end-to-end testing.
- `npm run import-sd -- <dir>`: import firmware SD/LittleFS data.
- `npm run import-fabric -- nvs.bin [--dry-run]`: move the ESP32's Matter fabric (CA, fabric, IPK, peers) here.

### Architecture

- **matter.js only for Matter.**
  - The controller is `ServerNode.create(ServerNode.RootEndpointWithoutGroupcast.with(ControllerBehavior))`. Do not use the deprecated `CommissioningController`, which is removed in matter.js 0.19.
  - Peers are `ClientNode`s in `server.peers.commissioned`.
  - Attribute changes arrive through `ChangeNotificationService` and are mirrored into `ValueCache`.
  - Commodity Tariff and Commodity Price events go to `TariffService`.
  - matter.js reads CLI flags into its env vars, so avoid flag names like `--storage` in scripts.
  - **Fabric import** (`matter/fabricImport.ts`, `MatterController.importFirmwareFabric`):
    - The firmware's fabric is fabric ID 1, with the controller as node 112233 (esp-matter `init(node, fabric, port)`). Its root `{rcacId:1}` signs an intermediate `{icacId:2}`, which signs the NOCs. The IPK is CHIP's test IPK `"temporary ipk 01"`.
    - The import writes the CA into matter.js's `certificates` storage context and builds the fabric with `FabricBuilder`. It registers peers with `peers.forAddress()` and runs offline (the node is never started).
    - matter.js issues NOCs with issuer `{icacId}` only, so an intermediate CA whose subject has other attributes is refused.
    - The Matter node-id sequence lives in the device registry (`nextNodeId`) and is passed to `ControllerBehavior` on each start, because matter.js doesn't persist it.
- **mDNS:** `net/mdnsResponder.ts` answers for `<hostname>.local` and `_http._tcp` with one socket per IPv4 interface. On Windows, the default multicast interface is often a virtual switch.
- **Units are the firmware's units:**
  - power in mW integers;
  - voltage in mV, current in mA;
  - battery state of charge in half-percent (0..200);
  - money as an integer × 10^decimals;
  - time as unix seconds.
  - Stored JSON uses watts (`w`) on the wire and converts to mW in memory.
- **Local time everywhere.** `process.env.TZ` is set from config before anything else, and every per-day key is a local `YYYY-MM-DD`. Use the helpers in `util/time.ts` and never use UTC date maths. Tests freeze "now" with `setClock`.
- **Storage is an interface.** Domain code uses only `storage/types.ts`. The JSON implementation lives in `storage/json/`. To add a database, implement `Storage` and add a driver to `createStorage`. Don't bypass the interface with `fs`.
- **`hems.ts` is the composition root.** API routes, MCP tools and jobs all receive the `Hems` object. Long-running pipeline work runs through `jobs.serial()`, so jobs never overlap.

### Configuration canvas (node-graph editor)

The UI models the home's **electrical topology**: power flow, not data flow. The HEM infers what to subscribe to and log.

- **The handle is the role.** A meter wired to the consumer unit's `grid` handle *is* the grid meter. Roles are never stored as device metadata.
  - `topology.streams()` derives the roles: `grid`, `solar` (any `solar*` handle), `battery` (an inverter's `battery` handle) or `load`.
  - `topology.appliances()` derives the schedulable loads.
- The consumer-unit handles are:
  - `grid`: exactly 1;
  - `solar_input`: 0..N, summed;
  - `battery`: 0..1;
  - `circuit_N`: 0..1 each;
  - `tariff`: the Commodity Tariff source.
  - Validity is structural (`isValidConnection` in the UI).
- **The graph is the source of truth** (`config/nodes.json`). Graph node ids are stable across device replacement, and logged streams and learned profiles are keyed by graph node id, not by Matter node id.
- The HEM itself is not a node on the canvas.

### Data and forecasting

- Log actuals at 1-minute resolution, sampled every 15 s and averaged. Roll up to hourly at midnight. Predict hourly.
- The **surplus** model is `surplus[h] = a[h]·solar_forecast[h] + b[h][dow]`.
  - It is trained nightly on up to 56 days of paired solar forecasts and the hourly grid series.
  - Its label is `−grid`, i.e. export.
  - It is used once there are 4 or more usable days. Until then the fallback is `solar − consumption`.
- **Consumption** forecast: the same weekday averaged over the last 4 weeks, falling back to recent days.
- The **solar** forecast comes from forecast.solar, behind `SolarForecastProvider`. Add Open-Meteo or Solcast as another provider rather than changing call sites.
- The **daily job** runs at 02:00 local: fetch solar, train the surplus model, train appliance profiles, build the consumption forecast, then the surplus forecast. A catch-up runs at boot and hourly if today's surplus forecast is missing.
- The **midnight job** rolls up yesterday, freezes its cost and split, and builds tomorrow's consumption forecast.
- **Cost and solar/grid split** follow the firmware's analytics.
  - The battery ledger carries over from day to day. It is anchored to state of charge when SoC is logged, with a 10 % reserve; otherwise it is Wh-integrated at 90 % round-trip efficiency.
  - Finished days are cached under `cache/`. Rebuild them with the MCP tool `recompute_days`.

### Scheduler

- Each appliance's learned run (average power × ⌈length⌉ hours) slides over the hourly surplus. The largest energy is placed first, and each placement is subtracted from the remaining surplus.
- Dishwashers and washers are **delay-start only**: never pause them mid-cycle.

### Linked appliance devices and OpenADR

- An appliance node's `settings.device` links it to a Matter dishwasher or laundry washer (`topology.applianceLinks()`); `/api/devices/endpoints?role=device` counts those claims instead of meter claims.
  - `ApplianceStateService` turns the device's Operational State and mode reports into a per-minute state log and a program catalogue (ids are stable indexes into the catalogue, not the device's mode values).
  - With a state log, training bounds cycles by the operational state and learns per-program stats (profile version 3). `pickProgram` sizes the run: the selected program today, else the weekday's most run, else all cycles; a program needs 3 runs.
- Cost model 2: grid energy held in the battery carries its cost (ledger `gk`/`gc`), so battery discharge is costed at what it was charged at, over 90 % round-trip.
- `/api/data/daily-energy` and `/api/cost/slots` are served from the usage history, refreshed every 5 minutes in the background; they answer `building:true` until the first refresh.
- The price forecast (Commodity Price `priceForecast`) fills blank tariff slots; recorded past slots are never overwritten except through `PUT /api/tariff/recorded`.
- `domain/openAdr.ts` is a port of the firmware's VEN state machine (fetch + MQTT.js). Its config and ids live in documents `openadr-config` and `openadr-ids`.

### Conventions

- Error responses are `text/plain` with a status code, like esp_http_server. Success bodies are JSON.
- Keep the UI changes minimal. The UI is shared with the firmware (`firmware/html_app`).
- Don't commit unless asked.
