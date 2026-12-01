# demo-control-api

**Language**: Node.js 20 / Fastify  
**Port**: 3001

## Role

Internal REST API that powers the Demo Control Panel in the ops dashboard. Orchestrates
config-driven failure injection, IoT device fleet management, and traffic control.

## Responsibilities

- **Failure injection**: runs the failures declared in the industry config
  (`industry.failures.catalog`) by pushing fault specs to each target service's
  uniform `/admin/faults` agent
- **IoT fleet management**: calls `iot-simulator`'s admin API to add/remove devices
- **Traffic control**: calls `traffic-bot`'s admin API to start, stop, or burst
- Owns "what is active" so the ops dashboard can show it

## How failure injection works

A failure is a list of time-staged steps; each step is a list of fault actions
(`{ type, target, rate, match, params }`, with `"$param"` substituting an operator
param). See `helm/values.yaml` → `industry.failures` and `src/failures/`.

- On start / step fire / stop / auto-clear, the orchestrator computes the **full desired
  fault set** per target and sends `PUT /admin/faults { lease_seconds, faults }` to it; a
  target left with nothing gets `DELETE /admin/faults`.
- Every 15s it re-pushes targets that have faults, so a restarted pod gets them back.
- Agents drop everything when the lease (60s) lapses: a crashed or restarted
  demo-control-api can never leave a fault switched on. State is in-memory only.
- Starting a failure that overlaps an active one (same target + fault type + match;
  for business exceptions, the same exception name or `"*"`) is rejected with 409.

Purely HTTP: no Kubernetes API access, no RBAC.

Config: `INDUSTRY_CONFIG_PATH` (mounted industry config.json), `FAULT_TARGETS`
(JSON `{service: baseUrl}`; falls back to the per-service `*_URL` vars),
`FAULT_CAPABILITIES_PATH` (optional capability matrix override),
`FAULT_LEASE_SECONDS`, `FAULT_RECONCILE_MS`.

## Key endpoints

### Failures
- `GET /api/v1/failures` — catalog with params (select options resolved), clear config, `available` / `unavailable_reason`
- `GET /api/v1/failures/active` — active failures: params, `started_at`, `expires_at`, `current_step`/`total_steps`, per-target status
- `POST /api/v1/failures/:id/start` `{ "params": { "rate": 30 }, "clear_mode": "auto", "clear_minutes": 10 }` — 201; 404 unknown, 409 conflict (`conflicts_with`), 422 invalid params / unavailable, 502 no target reachable
- `DELETE /api/v1/failures/active/:id` — stop one failure
- `POST /api/v1/failures/reset-all` — stop everything and clear every target agent (+ legacy IoT fault gates)
- `GET /api/v1/failures/targets` — debug: each target agent's own `GET /admin/faults`

### Scenarios (deprecated)
`/api/v1/scenarios`, `/scenarios/active`, `/scenarios/:id/start`, `/scenarios/reset-all` are a
compatibility shim over the failures API for the current ops-dashboard; they will be removed
when the dashboard moves to `/failures`.

### IoT device fleet
- `GET /api/v1/iot/device-types` — configured device types, metrics, and hierarchy
- `GET /api/v1/iot/devices` (optional `?type=`) — list devices
- `POST /api/v1/iot/devices` `{ "type": "train", "count": 1, "parent_id": "" }` — add device(s); a top-level device auto-spawns its configured children
- `DELETE /api/v1/iot/devices/:id` — remove a device (cascades to its children)
- `GET /api/v1/iot/fault-gates` — list active fault gates by device type
- `PUT /api/v1/iot/fault-gates/:type` `{ "enabled": true, "rate": 1.0, "metric": "iot.train.brake_pressure", "magnitude": { "type": "percent", "value": -40 } }` — set an ongoing, probabilistic problem
- `DELETE /api/v1/iot/fault-gates/:type` — disable/clear a fault gate

### Traffic control
- `GET /api/v1/traffic/status`
- `POST /api/v1/traffic/start`
- `POST /api/v1/traffic/stop`
- `POST /api/v1/traffic/burst`
- `POST /api/v1/traffic/scenario` `{ "scenario": "<name>" }`

## Build

```bash
npm install
npm run dev
npm test   # node:test; failure catalog/plan/orchestrator + routes
```
