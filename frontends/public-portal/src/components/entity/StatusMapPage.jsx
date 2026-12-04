import { useQuery } from '@tanstack/react-query'
import { useConfig } from '../../config/ConfigContext.jsx'
import { getDevices, unwrapDevices, deviceId } from '../../api/devices.js'
import { getEntities, unwrapEntities } from '../../api/entities.js'
import EntityMap from '../entitymap/EntityMap.jsx'
import Card from '../../ui/Card.jsx'

const DEFAULT_STATUS_COLORS = {
  ok: '#16a34a',
  warning: '#d97706',
  alert: '#dc2626',
  green: '#16a34a',
  amber: '#d97706',
  orange: '#ea580c',
  red: '#dc2626',
  blue: '#2563eb',
  slate: '#94a3b8',
  available: '#16a34a',
  occupied: '#dc2626',
  reserved: '#d97706',
}

const GOLDEN_ANGLE = Math.PI * (3 - Math.sqrt(5))

// Even spread of the k-th of n devices sharing a zone center: a sunflower
// (Vogel) spiral fills the disk uniformly with no overlaps. Callers sort the
// zone's ids first so each device keeps its spot across refreshes. (Hashing the
// id instead put near-identical ids -- atm-001, atm-007 -- on the same pixel.)
function clusterPosition(center, k, n, radius = 75) {
  const r = radius * Math.sqrt((k + 0.5) / n)
  const angle = k * GOLDEN_ANGLE
  return { x: center.x + Math.cos(angle) * r, y: center.y + Math.sin(angle) * r }
}

// FNV-1a hash of the full string, then two independent Wang-hash avalanche
// mixes to produce x and y. FNV-1a distributes well even for near-identical
// strings (same prefix, differing suffix); the avalanche mix breaks any
// residual correlation so x and y are genuinely independent.
function scatterFull(deviceId, vbW = 1000, vbH = 580, margin = 30) {
  let base = 2166136261
  for (let i = 0; i < deviceId.length; i++) {
    base ^= deviceId.charCodeAt(i)
    base = Math.imul(base, 16777619)
  }
  base = base >>> 0

  let hx = base
  hx = ((hx ^ (hx >>> 16)) >>> 0)
  hx = (Math.imul(hx, 0x45d9f3b) >>> 0)
  hx = ((hx ^ (hx >>> 16)) >>> 0)

  let hy = base
  hy = ((hy ^ (hy >>> 17)) >>> 0)
  hy = (Math.imul(hy, 0x9e3779b9) >>> 0)
  hy = ((hy ^ (hy >>> 15)) >>> 0)

  return {
    x: margin + (hx % (vbW - margin * 2)),
    y: margin + (hy % (vbH - margin * 2)),
  }
}

// Generic `status-map` public-portal screen template. Static item positions
// from config, real-time status colors from the devices API or entity engine.
// Works for ATM locators, seating charts, parking lots — anything where items
// have fixed locations and only their status changes.
//
// Device source (default when no entityType): GET /api/v1/iot/devices on
// iot-simulator. Each device carries `status` (ok | warning | alert, derived from
// its readings vs the metric ranges) and, when its iot deviceType declares
// `zones`, a `zone`.
//   - locations: [{ id, x, y, label }]   pin specific device/entity ids
//   - clusterBy: 'zone' (or any device field, e.g. 'type', 'parent_id') with
//     zonePositions: { <value>: { x, y } } on the screen, falling back to
//     terminology.iotZonePositions. Devices whose value has no position are
//     scattered across the canvas rather than dropped.
//   - clusterRadius: how far (viewBox units) devices scatter around their zone
//     center. Default 75.
//   - deviceType: only show devices of this iot type.
export default function StatusMapPage({
  viewBox,
  background,
  source,
  entityType,
  clusterBy,
  locations,
  statusColors,
  labelField,
  label,
  title,
  zonePositions: zonePositionsProp,
  clusterRadius,
  deviceType,
}) {
  const config = useConfig()
  const term = config?.terminology ?? {}
  const colorMap = { ...DEFAULT_STATUS_COLORS, ...(statusColors ?? {}) }

  const isDevices = source === 'devices' || (!entityType && !source)

  const { data: devicesData, isLoading: devicesLoading } = useQuery({
    queryKey: ['devices', deviceType ?? null],
    queryFn: () => getDevices(deviceType),
    refetchInterval: 15_000,
    enabled: isDevices,
  })

  const { data: entitiesData, isLoading: entitiesLoading } = useQuery({
    queryKey: ['entities', entityType],
    queryFn: () => getEntities(entityType),
    refetchInterval: 15_000,
    enabled: !isDevices && !!entityType,
  })

  const isLoading = isDevices ? devicesLoading : entitiesLoading

  const devices = isDevices ? unwrapDevices(devicesData) : []
  const [,, vbW, vbH] = (viewBox ?? '0 0 1000 580').split(' ').map(Number)
  let sprites = []

  if (locations && locations.length > 0) {
    const statusById = {}
    if (isDevices) {
      for (const d of devices) statusById[deviceId(d)] = d.status
    } else {
      for (const e of unwrapEntities(entitiesData)) statusById[e.id] = e.state
    }
    sprites = locations.map((loc) => ({
      id: loc.id,
      coordinate: { x: loc.x, y: loc.y },
      color: colorMap[statusById[loc.id]] ?? colorMap.slate,
      label: loc.label,
    }))
  } else if (isDevices) {
    const field = clusterBy || null
    const centers = (field && (zonePositionsProp ?? term.iotZonePositions)) || {}
    const radius = Number.isFinite(clusterRadius) ? clusterRadius : undefined
    // Rank each device within its zone (by id) so the spiral spreads them evenly.
    const zoneIds = {}
    for (const d of devices) {
      const id = deviceId(d)
      if (!id || !field) continue
      const key = d?.[field]
      if (!zoneIds[key]) zoneIds[key] = []
      zoneIds[key].push(id)
    }
    for (const ids of Object.values(zoneIds)) ids.sort()
    for (const d of devices) {
      const id = deviceId(d)
      if (!id) continue
      const center = field ? centers[d?.[field]] : undefined
      const hasCenter = center && Number.isFinite(center.x) && Number.isFinite(center.y)
      const peers = hasCenter ? zoneIds[d?.[field]] : null
      sprites.push({
        id,
        coordinate: hasCenter
          ? clusterPosition(center, peers.indexOf(id), peers.length, radius)
          : scatterFull(id, vbW || 1000, vbH || 580),
        color: colorMap[d.status] ?? colorMap.slate,
        label: labelField ? d?.[labelField] : undefined,
      })
    }
  }

  const legend = [
    { color: colorMap.ok, label: 'Operational' },
    { color: colorMap.warning, label: 'Degraded' },
    { color: colorMap.alert, label: 'Out of Service' },
  ]

  const heading = title ?? label ?? 'Map'

  return (
    <Card title={heading} action={<span className="text-xs text-slate-400">{isLoading ? '…' : `${sprites.length} locations`}</span>}>
      <EntityMap
        viewBox={viewBox ?? '0 0 1000 580'}
        background={background}
        sprites={sprites}
        legend={legend}
        emptyMessage={isLoading ? 'Loading…' : isDevices ? 'No devices reporting.' : 'No locations configured.'}
      />
    </Card>
  )
}
