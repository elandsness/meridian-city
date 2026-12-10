import { useQuery } from '@tanstack/react-query'
import { useConfig } from '../config/ConfigContext'
import { getEntities, unwrapEntities } from '../api/entities.js'
import { getEntityDef } from './entity/entityConfig.js'
import { toSprites, routeOverlay, routeStatus } from './entity/entityMapData.js'
import EntityMap from './entitymap/EntityMap.jsx'
import Card from '../ui/Card.jsx'
import Badge from '../ui/Badge.jsx'

// Live network map for any entity type with computed.position. When the entity
// declares named routes (computed.position.routes + pathField), the network
// (lines + stations) and a per-route status list come from that same config --
// e.g. the city's transit lines -- unless the module passes its own `guides`.
export default function NetworkMapWidget({ entityType, viewBox, background, guides, labelField, title, label }) {
  const config = useConfig()
  const def = getEntityDef(config, entityType)

  const { data, isLoading } = useQuery({
    queryKey: ['entities', entityType],
    queryFn: () => getEntities(entityType),
    refetchInterval: 8000,
    enabled: !!entityType,
  })

  const entities = unwrapEntities(data)
  const sprites = toSprites(entities, def, labelField)
  const overlay = routeOverlay(def)
  const routes = routeStatus(def, entities)

  return (
    <Card
      title={title || label || def?.displayNamePlural || entityType}
      action={<span className="text-xs text-slate-400">{sprites.length} active</span>}
    >
      <div className="rounded-xl bg-slate-50 border border-slate-100 p-2">
        <EntityMap
          viewBox={viewBox || '0 0 1000 600'}
          background={background}
          guides={guides || overlay.guides}
          waypoints={guides ? [] : overlay.waypoints}
          sprites={sprites}
          emptyMessage={isLoading ? 'Loading…' : 'Nothing active right now.'}
        />
      </div>
      {routes.length > 0 && (
        <div className="mt-3">
          {routes.map((r) => (
            <div key={r.id} className="flex items-center justify-between gap-3 py-2 border-b border-slate-100 last:border-0">
              <div className="flex items-center gap-2.5 min-w-0">
                <span className="w-3 h-3 rounded-full shrink-0" style={{ background: r.color || '#94a3b8' }} />
                <div className="min-w-0">
                  <p className="text-sm font-medium text-slate-900 truncate">{r.name}</p>
                  {r.subtitle && <p className="text-xs text-slate-500">{r.subtitle}</p>}
                </div>
              </div>
              {r.status
                ? <Badge tone={r.status.tone}>{r.status.label}</Badge>
                : <span className="text-xs text-slate-400">No service</span>}
            </div>
          ))}
        </div>
      )}
    </Card>
  )
}
