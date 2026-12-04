import { getStateMeta } from './entityConfig.js'

const TONE_COLOR = {
  slate: '#94a3b8',
  blue: '#2563eb',
  amber: '#d97706',
  orange: '#ea580c',
  green: '#16a34a',
  red: '#dc2626',
}

// Maps a list of entity API responses to EntityMap's `sprites` prop. Position
// comes straight from the entity's backend-computed `position` field (see
// movement-service) -- never invented client-side. An entity with no position
// yet (not tracked by movement-service, or a fresh row before its first tick)
// is simply omitted rather than rendered at a guessed spot. `labelField` is an
// optional screen-config option naming which field to show next to the sprite
// (no entity-type-specific field name is ever assumed here).
//
// Terminal-state entities (config-declared terminal:true) are excluded --
// found via an actual live check: the entity API never stops returning
// completed/historical rows, so without this a "live" map silently
// accumulates every entity that ever finished, piling sprites on top of
// each other at the terminal waypoint forever. Generalizes AirfieldMap.jsx's own
// hardcoded TERMINAL_STATES filter (departed/arrived/cancelled) via config
// instead of a hardcoded status list.
export function toSprites(entities, def, labelField) {
  return entities
    .filter((e) => e.position && typeof e.position.x === 'number')
    .filter((e) => !getStateMeta(def, e.state).terminal)
    .map((e) => {
      const meta = getStateMeta(def, e.state)
      return {
        id: e.id,
        coordinate: { x: e.position.x, y: e.position.y },
        target: { x: e.position.target_x, y: e.position.target_y },
        path: e.position.path,
        rotation: (typeof e.position?.target_x === "number" && typeof e.position?.target_y === "number")
            ? Math.atan2(e.position.target_y - e.position.y, e.position.target_x - e.position.x) * (180 / Math.PI) + 90
            : 0,
        glyph: meta.glyph,
        color: TONE_COLOR[meta.tone] || TONE_COLOR.slate,
        label: labelField ? e[labelField] : undefined,
      }
    })
}

export function toLegend(def) {
  if (!def?.states) return []
  return Object.entries(def.states)
    .filter(([, meta]) => meta.glyph || meta.tone)
    .map(([id, meta]) => ({
      label: meta.label ?? id,
      glyph: meta.glyph,
      color: TONE_COLOR[meta.tone] || TONE_COLOR.slate,
    }))
}

// Severity used to pick one status per route when several instances share it.
const TONE_SEVERITY = { red: 5, orange: 4, amber: 3, blue: 2, slate: 1, green: 0 }

// Routed entities (computed.position.pathField + routes; see movement-service)
// carry their whole network in config. This turns it into EntityMap guides
// (one polyline per route, in the route's color) and station waypoints, deduped
// where routes share a stop (an interchange) so it's drawn and labelled once.
export function routeOverlay(def) {
  const routes = def?.computed?.position?.routes
  if (!routes || typeof routes !== 'object') return { guides: [], waypoints: [] }
  const guides = []
  const stations = new Map()
  for (const [id, r] of Object.entries(routes)) {
    const pts = Array.isArray(r?.waypoints) ? r.waypoints : []
    guides.push({ id, color: r.color, width: r.width ?? 5, dash: r.dash, waypoints: pts })
    for (const p of pts) {
      const key = `${p.x},${p.y}`
      const prev = stations.get(key)
      stations.set(key, {
        id: key, x: p.x, y: p.y, name: p.name ?? prev?.name,
        color: prev?.color ?? r.color,
        label: prev?.label ?? (p.label ? { ...p.label } : undefined),
      })
    }
  }
  return { guides, waypoints: [...stations.values()] }
}

// One row per configured route: its name/subtitle/color plus the label + tone
// of the most severe state any active (non-terminal) instance on it is in.
export function routeStatus(def, entities) {
  const pos = def?.computed?.position
  if (!pos?.routes || !pos.pathField) return []
  const active = entities.filter((e) => !getStateMeta(def, e.state).terminal)
  return Object.entries(pos.routes).map(([id, r]) => {
    const metas = active.filter((e) => String(e[pos.pathField]) === id).map((e) => getStateMeta(def, e.state))
    const worst = metas.sort((a, b) => (TONE_SEVERITY[b.tone] ?? 0) - (TONE_SEVERITY[a.tone] ?? 0))[0]
    return {
      id,
      name: r.name ?? id,
      subtitle: r.subtitle,
      color: r.color,
      count: metas.length,
      status: worst ? { label: worst.label, tone: worst.tone } : null,
    }
  })
}
