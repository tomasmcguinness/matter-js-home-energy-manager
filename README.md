# Home Energy Manager (matter.js)

A portable port of the ESP32-P4 Home Energy Manager. It runs anywhere Node.js does: a PC, a Raspberry Pi or Docker.

It works in four steps:

1. Acts as a **Matter controller**. It commissions power meters, inverter bridges and tariff sources, and subscribes to their measurements. Matter support comes from [matter.js](https://github.com/matter-js/matter.js).
2. Logs **1-minute power** for every meter in the home's electrical topology, then rolls it up to hourly.
3. Forecasts **solar** (forecast.solar), **consumption** and **surplus**. Surplus comes from an on-device regression on the solar forecast.
4. Learns **appliance profiles** and schedules each appliance's run window against the predicted surplus.
   An appliance can be linked to a Matter dishwasher or laundry washer. Its operational state then bounds each cycle, and profiles are learned per program.

Optionally, it also acts as an **OpenADR 3.1 VEN** and reports the day's demand forecast to a VTN (Settings → OpenADR).

The React UI (node-graph topology editor, power charts, forecasts, schedule) is the firmware's UI, nearly unchanged.

## Quick start

Requires Node.js 22.13 or later. `@matter/nodejs` is a direct dependency because, as an optional dependency of `@matter/main`, npm silently skips it on Node 22.0–22.12 and the server then fails with `Cannot find package '@matter/nodejs'`.

```bash
npm install
npm run build        # builds ui/dist and server/dist
npm start            # http://localhost:8080
```

For development, run the API with reload and the Vite UI against it:

```bash
npm run dev          # API on :8080 (tsx watch)
npm run dev:ui       # UI on :5173, proxying /api, /ws, /controller, /mcp to :8080
```

`npm run dev-mock -w ui` runs the UI against built-in mock data, with no server needed.

### Try it without hardware

```bash
npm run fake-meter   # prints a manual pairing code
```

1. Run `npm run fake-meter` and note the pairing code it prints.
2. Open **Devices → Add device** and enter the code.
3. On **Topology**, wire the meter to the consumer unit's **Grid** handle.

Live power then appears over the WebSocket, and minute records start in `data/series/grid/`. Start a second fake meter with `npm run fake-meter -- --port 5542 --discriminator 3842 --watts -1500`. It reports −1500 W, so it can stand in for a solar inverter.

To fill in history, use `POST /api/test/generate-sample-data?date=YYYY-MM-DD`, then `POST /api/test/run-daily-job`. The UI's Test page has buttons for both.

## Configuration

Settings are applied in this order, each overriding the one before:

1. Defaults.
2. A JSON file: `$HEMS_CONFIG`, else `./hems.config.json`. See [`hems.config.example.json`](hems.config.example.json).
3. Environment variables.

| Variable | Default | |
|---|---|---|
| `HEMS_HTTP_PORT` | 8080 | UI, REST, `/ws`, `/mcp` |
| `HEMS_DATA_DIR` | `./data` | All persisted data (see below) |
| `HEMS_TZ` | `Europe/London` | Every per-day file is keyed by local date in this zone |
| `HEMS_SOLAR_LAT` / `_LON` / `_TILT` / `_AZIMUTH` / `_KWP` | firmware's values | forecast.solar site (azimuth: 0 = south, −90 = east) |
| `HEMS_MDNS_HOSTNAME` | home-energy-manager | Served as `<name>.local` (plus an `_http._tcp` service); empty disables |
| `HEMS_MATTER` | 1 | `0` runs without the Matter controller |
| `HEMS_MATTER_PORT` | 5580 | Matter operational UDP port |
| `HEMS_LOG_LEVEL` | info | App log level |
| `MATTER_LOG_LEVEL` | notice | matter.js log level |

The controller needs mDNS (UDP 5353) and IPv6 link-local on the LAN, as any Matter controller does. In Docker, use `--network host`.

## Storage

All data is JSON under `HEMS_DATA_DIR`. Domain code only ever sees the interfaces in [`server/src/storage/types.ts`](server/src/storage/types.ts), so a database can replace the files by implementing `Storage` and adding a driver to `createStorage()`.

```
series/<stream>/<date>.ndjson   1-min power, one {"t":unix,"w":watts} line per minute, append-only
hourly/<stream>/<date>.json     hourly rollups
forecast/{solar,consumption,surplus}/<date>.json
models/surplus-model.json, models/profile-<node>.json
appliance/state-<node>/<date>.ndjson   linked appliance device state per minute
appliance/programs-<node>.json      an appliance's program catalogue
tariff/{tariff,price}/<date>.json   96 x 15-min slots
cache/{cost,split}/<date>.json      derived, rebuildable (MCP recompute_days)
logs/subs/<date>.ndjson         Matter subscription events (/api/diagnostics)
state/                          price-forecast, usage-history, openadr-config, openadr-ids
config/nodes.json, config/devices.json
matter/                         matter.js fabric + peer storage
```

The stream ids are:

- `grid`: the grid meter;
- `node-<graphId>`: any other metered node;
- `soc-<graphId>`: a battery's state of charge.

### Importing ESP32 history

```bash
npm run import-sd -- /path/to/sdcard --littlefs /path/to/littlefs-dump
```

The importer converts the firmware's binary files (`grid-*`, `node-*`, `nodeh-*`, `soc-*`, `state-*`, forecasts, `surplus-model`, `profile-*` (versions 1 to 3), `programs-*`, `tariff-*`, `price-*`, `price-forecast`), the cost and split caches, `nodes.json` and `devices.json`.

This copies data only. To keep the devices too, move the fabric (next section).

### Moving the ESP32's Matter fabric

The ESP32's Matter fabric can move to this server, so devices keep working without being re-commissioned.

1. **Dump the ESP32's NVS partition** (it holds the fabric's private keys, so keep the file safe; `*.bin` is git-ignored):

   ```bash
   esptool.py --chip esp32p4 -p <port> read_flash 0x10000 0xC000 nvs.bin
   ```

2. **Check the dump.** This changes nothing:

   ```bash
   npm run import-fabric -- nvs.bin --dry-run
   ```

   It reports:
   - the fabric (fabric ID, controller node ID, compressed fabric ID);
   - whether the CA keys match their certificates and the IPK verifies;
   - which of the ESP32's devices are advertising on the LAN, and whether the ESP32 is still acting as controller.

3. **Power the ESP32 off, or reflash it.** Two controllers with the same identity on one fabric interfere with each other, so the import refuses to run while it can see the ESP32.

4. **Import.** Stop the server first. Add `--force` if this server already has its own fabric; that fabric is moved aside to `data/matter.bak-<time>`, and any devices commissioned into it are lost to this server.

   ```bash
   npm run import-sd -- /path/to/sdcard --littlefs /path/to/littlefs-dump   # optional: history, topology, device names
   npm run import-fabric -- nvs.bin
   ```

5. **Start the server.** It connects to every device, subscribes, and reads the structure of any device it doesn't already know.

How the import works:
- It installs the firmware's root and intermediate CA and the same fabric: fabric ID, controller node ID, IPK and vendor ID. It issues the controller a fresh operational certificate, because esp-matter regenerates its controller key at every boot, so there is no stored key to move.
- It registers the firmware's devices as commissioned peers. Matter node IDs continue from the firmware's counter.
- It works with esp-matter's default (test) credentials issuer, whose keys live in NVS. Builds that use NVS encryption or a custom issuer can't be imported.

## MCP

`POST /mcp` is a stateless Streamable-HTTP MCP server. Its 13 tools cover:

- topology, power series, daily energy and the battery source;
- forecasts, the schedule, appliance profiles and the tariff;
- battery-mix trace, stream health and data files;
- recompute days and refresh forecast.

Inspect it with `npx @modelcontextprotocol/inspector`, using the URL `http://localhost:8080/mcp`.

## Layout

```
server/src/
  main.ts, config.ts, hems.ts      entry, configuration, composition root
  matter/controller.ts             matter.js controller: commission, interview, subscriptions, ECM window
  domain/                          valueCache, topology, deviceRegistry, powerLogger, energy (cost/split/battery ledger),
                                   forecasting (consumption + surplus regression), appliances (profiles + scheduler),
                                   tariff (Commodity Tariff/Price), priceForecast, solarForecast, jobs (02:00 / midnight),
                                   applianceState (linked appliance devices), subscriptionLog, openAdr (VEN)
  storage/                         interfaces + JSON implementation
  api/                             Fastify routes (same paths/shapes as the firmware), /ws, /mcp
  tools/importSd.ts                firmware SD importer
  tools/importFabric.ts, nvs.ts    firmware fabric importer, NVS partition reader
  matter/fabricImport.ts           reads the CA / fabric / IPK / node list out of an NVS dump
server/scripts/fakeMeter.ts        simulated Matter meter
server/test/                       vitest
ui/                                React 19 + Vite + xyflow (from firmware/html_app)
```

## Differences from the firmware

- The Matter stack is matter.js instead of esp-matter. The controller uses the `ServerNode` + `ControllerBehavior` API. The ESP32's fabric can be moved across, so devices don't need re-commissioning (see above).
- **Devices → Add device** commissions on-network devices directly, so the companion app is optional. The companion API is still served under `/api/companion`.
- `/api/factory-reset` wipes the data dir and exits. Run the server under a supervisor (systemd, Docker `restart:`) so it comes back.
- The ESP-only `/debug/mdns`, `/debug/ping6` and `/debug/routes6` routes are gone. `/debug/files` browses the JSON store.
- The forecast.solar site comes from configuration instead of being hardcoded.
- The OpenADR VEN uses `fetch` and MQTT.js (`mqtt`) instead of esp_http_client and esp-mqtt. `/api/diagnostics` reports the Node process's memory instead of the ESP32's heap.
