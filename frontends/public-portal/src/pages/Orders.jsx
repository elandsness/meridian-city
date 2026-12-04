import { useQuery } from '@tanstack/react-query'
import { Link } from 'react-router-dom'
import { getOrders, storeConfig } from '../api/store.js'
import { useAuth } from '../context/AuthContext.jsx'
import Card from '../ui/Card.jsx'
import Badge from '../ui/Badge.jsx'
import Timeline from '../ui/Timeline.jsx'
import { formatCents } from '../lib/format.js'
import { useConfig } from '../config/ConfigContext'

/**
 * The happy path through the order entity's lifecycle, read from config:
 * starting at `initial`, follow the first non-exception transition out of each
 * state until a terminal one. The initial (pre-checkout) state is left off --
 * an order only exists here once it's been checked out.
 */
export function happyPath(def) {
  if (!def?.initial) return []
  const path = []
  const seen = new Set()
  let state = def.initial
  while (state && !seen.has(state)) {
    seen.add(state)
    if (state !== def.initial) path.push(state)
    if (def.states?.[state]?.terminal) break
    const next = (def.transitions || []).find((t) => t.from === state && !t.exception)
    state = next?.to
  }
  return path
}

function buildSteps(path, states, current) {
  const idx = path.indexOf(current)
  const finished = states?.[current]?.terminal && idx >= 0
  return path.map((s, i) => ({
    label: states?.[s]?.label || s,
    state: i < idx || (finished && i === idx) ? 'done' : i === idx ? 'current' : 'pending',
  }))
}

export default function Orders() {
  const { user } = useAuth()
  const ownerId = user?.id
  const cfg = useConfig()
  const store = storeConfig(cfg)
  const def = cfg?.entities?.[store.entity]
  const path = happyPath(def)

  const { data, isLoading } = useQuery({
    queryKey: ['orders', store.entity, ownerId],
    queryFn: () => getOrders({ entity: store.entity, ownerId }),
    enabled: !!ownerId,
    refetchInterval: 10000, // watch the lifecycle advance
  })

  // Orders still in the initial (pre-checkout) state were never checked out.
  const orders = (data || []).filter((o) => o.state !== def?.initial)

  return (
    <div className="space-y-6">
      <div className="flex items-center justify-between">
        <div>
          <h1 className="text-2xl font-bold tracking-tight">Your {(def?.displayNamePlural || 'orders').toLowerCase()}</h1>
          <p className="text-slate-500 text-sm mt-1">Track your {store.title.toLowerCase()} orders.</p>
        </div>
        <Link to="/store" className="text-sm text-meridian-blue hover:underline font-medium">Back to store</Link>
      </div>

      {isLoading && <p className="text-slate-500">Loading…</p>}

      {!isLoading && orders.length === 0 && (
        <Card>
          <div className="text-center py-8">
            <p className="text-slate-500">You haven't placed any orders yet.</p>
            <div className="mt-4 flex justify-center">
              <Link to="/store" className="text-sm text-meridian-blue hover:underline font-medium">Visit the {store.title.toLowerCase()}</Link>
            </div>
          </div>
        </Card>
      )}

      {orders.map((order) => {
        const stateDef = def?.states?.[order.state] || {}
        return (
          <Card key={order.id}>
            <div className="grid grid-cols-1 lg:grid-cols-3 gap-6">
              <div className="lg:col-span-2">
                <div className="flex items-center justify-between gap-3">
                  <div>
                    <div className="font-medium text-slate-900 font-mono text-sm">{order.id}</div>
                    <div className="text-xs text-slate-500 mt-0.5">
                      {order.item_count} item{order.item_count === 1 ? '' : 's'} · {formatCents(order.total_cents)}
                    </div>
                  </div>
                  <Badge tone={stateDef.tone || 'slate'}>{stateDef.label || order.state}</Badge>
                </div>
                <div className="mt-3 space-y-1">
                  {(Array.isArray(order.items) ? order.items : []).map((it) => (
                    <div key={it.product_id} className="flex justify-between text-sm text-slate-600">
                      <span>{it.product_name} × {it.quantity}</span>
                      <span>{formatCents(it.unit_price_cents * it.quantity)}</span>
                    </div>
                  ))}
                </div>
              </div>
              <div className="lg:border-l lg:border-slate-100 lg:pl-6">
                {stateDef.isError
                  ? <p className="text-sm text-red-600">{stateDef.label || order.state}</p>
                  : <Timeline steps={buildSteps(path, def?.states, order.state)} />}
              </div>
            </div>
          </Card>
        )
      })}
    </div>
  )
}
