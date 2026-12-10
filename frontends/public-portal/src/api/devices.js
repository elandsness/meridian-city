import client from './client.js'

// iot-simulator serves GET /api/v1/iot/devices -> { items: [{ id, type, parent_id?,
// zone?, status, values }] }. The gateway forwards /api/v1/iot/* verbatim; there is
// no /api/v1/devices route. Optional `type` filters by device type.
export function getDevices(type) {
  return client
    .get('/api/v1/iot/devices', { params: type ? { type } : undefined })
    .then((r) => r.data)
}

// Defensive unwrap (docs/API_CONVENTIONS.md): accept a bare array or { items }.
export function unwrapDevices(data) {
  return Array.isArray(data) ? data : Array.isArray(data?.items) ? data.items : []
}

export const deviceId = (d) => d?.id ?? d?.device_id ?? ''
