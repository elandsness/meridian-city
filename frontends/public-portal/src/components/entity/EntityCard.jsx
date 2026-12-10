import React from 'react'
import Card from '../../ui/Card.jsx'
import JourneyStepper from './JourneyStepper.jsx'
import { normalizeFieldSpecs, formatFieldValue } from './entityFields.js'
import { toneBadgeClass } from './entityConfig.js'

// Engine ids are short (`<idPrefix>-<5 chars>`, e.g. bkg-7K2QX) and double as the
// customer's reference, so show them whole; only clip long foreign ids.
export function displayEntityId(id) {
  if (!id) return ''
  return id.length > 16 ? id.slice(-6) : id
}

// `fields` (screen config): entity fields shown under the title, see
// entityFields.normalizeFieldSpecs. Rows with no value on this instance are skipped.
export default function EntityCard({ entity, def, stepsProp, label, fields }) {
  const stateMeta = def?.states?.[entity.state] ?? {}
  const specs = normalizeFieldSpecs(fields, def)
  const rows = specs
    .map((spec) => ({ spec, value: formatFieldValue(entity, spec, def) }))
    .filter((r) => r.value != null)

  return (
    <Card>
      <div className="flex items-start justify-between gap-3 mb-4">
        <div>
          <p className="font-semibold text-slate-900">{def?.displayName ?? label} {displayEntityId(entity.id)}</p>
          <p className="text-xs text-slate-400 mt-0.5">
            {entity.created_at ? new Date(entity.created_at).toLocaleString() : ''}
          </p>
        </div>
        <span className={`text-xs px-2 py-0.5 rounded-full font-medium ${toneBadgeClass(stateMeta.tone)}`}>
          {stateMeta.label ?? entity.state}
        </span>
      </div>
      {rows.length > 0 && (
        <dl className="grid grid-cols-2 sm:grid-cols-3 gap-x-4 gap-y-2 mb-4">
          {rows.map(({ spec, value }) => (
            <div key={spec.key} className="min-w-0">
              <dt className="text-[11px] uppercase tracking-wide text-slate-400">{spec.label}</dt>
              <dd className="text-sm font-medium text-slate-800 truncate" title={value}>{value}</dd>
            </div>
          ))}
        </dl>
      )}
      <JourneyStepper entity={entity} def={def} stepsProp={stepsProp} />
    </Card>
  )
}
