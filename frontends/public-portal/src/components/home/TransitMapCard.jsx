import { Link } from 'react-router-dom'
import TransitPanel from '../TransitPanel.jsx'
import Card from '../../ui/Card.jsx'
import { useConfig } from '../../config/ConfigContext'

function LiveBadge() {
  return (
    <span className="inline-flex items-center gap-1.5 text-xs text-red-600">
      <span className="w-2 h-2 rounded-full bg-red-500 animate-pulse" />
      Live
    </span>
  )
}

// Home `transit-map` module without an entityType: the schematic transit
// panel (live transit API, or the module's own `routes`). With an entityType,
// the registry renders NetworkMapWidget instead -- see componentRegistry.jsx.
export default function TransitMapCard({ routes, title, label }) {
  const cfg = useConfig()
  return (
    <Card title={title ?? label ?? `${cfg.company?.name ?? ''} transit`.trim()} action={<LiveBadge />}>
      <TransitPanel routes={routes} />
    </Card>
  )
}
