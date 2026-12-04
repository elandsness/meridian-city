import { useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import Card from '../../ui/Card.jsx'
import Button from '../../ui/Button.jsx'
import { inputClass } from '../../ui/form.js'
import { useConfig } from '../../config/ConfigContext.jsx'
import { lookupEntity } from '../../api/entities.js'
import { getEntityDef } from '../entity/entityConfig.js'
import EntityCard from '../entity/EntityCard.jsx'

// Public "track by reference" home module (`template: entity-tracker`). A
// signed-out visitor types one reference and sees that single instance's state
// and stepper -- never a list. Backed by entity-engine's
// GET /api/v1/entities/{type}/lookup, which accepts only `id` or a field
// declared `unique: true` and returns at most one instance.
//
// Props:
//   entityType + lookupField (default "id") + steps + fields -- one lookup, or
//   lookups: [{ entityType, field, steps, fields }] -- tried in order, first hit
//     wins (e.g. a booking by id, then a container by container_number).
//   title, description, placeholder, buttonLabel, notFoundMessage -- copy.
function normalizeLookups({ lookups, entityType, lookupField, steps, fields }) {
  const list = Array.isArray(lookups) && lookups.length
    ? lookups
    : entityType ? [{ entityType, field: lookupField, steps, fields }] : []
  return list
    .filter((l) => l && l.entityType)
    .map((l) => ({ ...l, field: l.field || 'id' }))
}

async function runLookups(lookups, value) {
  for (const l of lookups) {
    try {
      const entity = await lookupEntity(l.entityType, l.field, value)
      if (entity?.id) return { lookup: l, entity }
    } catch (err) {
      // 404 = not this one, try the next; 400 = misconfigured field, also skip.
      const status = err?.response?.status
      if (status !== 404 && status !== 400) throw err
    }
  }
  return null
}

export default function TrackByReference(props) {
  const { title, description, placeholder, buttonLabel, notFoundMessage } = props
  const cfg = useConfig()
  const lookups = normalizeLookups(props)
  const [input, setInput] = useState('')
  const [reference, setReference] = useState('')

  const { data, isFetching, isError, isFetched } = useQuery({
    queryKey: ['entity-tracker', lookups.map((l) => `${l.entityType}:${l.field}`).join('|'), reference],
    queryFn: () => runLookups(lookups, reference),
    enabled: !!reference,
    refetchInterval: (q) => (q.state.data ? 10_000 : false),
    retry: false,
  })

  const def = data ? getEntityDef(cfg, data.lookup.entityType) : null

  return (
    <Card title={title ?? 'Track by reference'}>
      {description && <p className="text-sm text-slate-500 mb-3">{description}</p>}
      <form
        className="flex flex-col sm:flex-row gap-2"
        onSubmit={(e) => {
          e.preventDefault()
          setReference(input.trim())
        }}
      >
        <input
          className={inputClass}
          aria-label={placeholder ?? 'Reference'}
          placeholder={placeholder ?? 'Enter your reference'}
          value={input}
          onChange={(e) => setInput(e.target.value)}
          maxLength={64}
        />
        <Button type="submit" variant="primary" size="md" disabled={!input.trim() || isFetching}>
          {isFetching && !data ? 'Looking…' : (buttonLabel ?? 'Track')}
        </Button>
      </form>

      <div className="mt-4">
        {isError && (
          <p className="text-sm text-red-600 bg-red-50 border border-red-200 rounded-xl px-4 py-3">
            We couldn't check that right now. Please try again.
          </p>
        )}
        {!isError && reference && isFetched && !isFetching && !data && (
          <p className="text-sm text-slate-600 bg-slate-50 border border-slate-200 rounded-xl px-4 py-3">
            {notFoundMessage ?? `We couldn't find "${reference}". Check the reference and try again.`}
          </p>
        )}
        {data && (
          <EntityCard
            entity={data.entity}
            def={def}
            stepsProp={data.lookup.steps}
            fields={data.lookup.fields}
            label={def?.displayName}
          />
        )}
      </div>
    </Card>
  )
}
