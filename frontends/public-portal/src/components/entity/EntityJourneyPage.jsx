import { useState } from 'react'
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query'
import { useConfig } from '../../config/ConfigContext.jsx'
import { useAuth } from '../../context/AuthContext.jsx'
import { useNavigate } from 'react-router-dom'
import { getEntities, createEntity, unwrapEntities } from '../../api/entities.js'
import { displayName } from '../../lib/format.js'
import { inputClass, labelClass } from '../../ui/form.js'
import Card from '../../ui/Card.jsx'
import Button from '../../ui/Button.jsx'
import { getEntityDef } from './entityConfig.js'
import { normalizeStartForm, startFormBody } from './entityFields.js'
import EntityCard from './EntityCard.jsx'

// Small create form rendered from the screen's `startForm` (field keys of the
// entity def): enum -> select, number -> numeric input, else text.
function StartForm({ specs, title, submitLabel, onSubmit, onCancel, isPending, error }) {
  const [values, setValues] = useState(() =>
    Object.fromEntries(specs.map((s) => [s.key, s.kind === 'enum' && s.required ? s.values[0] ?? '' : ''])),
  )
  const set = (key) => (e) => setValues((v) => ({ ...v, [key]: e.target.value }))

  return (
    <Card>
      <form
        className="space-y-4"
        onSubmit={(e) => {
          e.preventDefault()
          onSubmit(startFormBody(specs, values))
        }}
      >
        <h2 className="text-lg font-semibold text-slate-900">{title}</h2>
        <div className="grid gap-4 sm:grid-cols-2">
          {specs.map((s) => (
            <div key={s.key}>
              <label htmlFor={`start-${s.key}`} className={labelClass}>
                {s.label}{s.required ? ' *' : ''}
              </label>
              {s.kind === 'enum' ? (
                <select id={`start-${s.key}`} className={inputClass} value={values[s.key]} onChange={set(s.key)} required={s.required}>
                  {!s.required && <option value="">No preference</option>}
                  {s.values.map((v) => <option key={v} value={v}>{v}</option>)}
                </select>
              ) : (
                <input
                  id={`start-${s.key}`}
                  className={inputClass}
                  type={s.kind === 'number' ? 'number' : 'text'}
                  inputMode={s.kind === 'number' ? 'decimal' : undefined}
                  min={s.kind === 'number' ? 0 : undefined}
                  step={s.kind === 'number' ? 'any' : undefined}
                  placeholder={s.placeholder}
                  value={values[s.key]}
                  onChange={set(s.key)}
                  required={s.required}
                />
              )}
            </div>
          ))}
        </div>
        {error && (
          <p className="text-sm text-red-600 bg-red-50 border border-red-200 rounded-xl px-4 py-3">
            {error?.response?.data?.message ?? "That didn't go through. Please try again."}
          </p>
        )}
        <div className="flex gap-3">
          <Button type="submit" variant="primary" size="md" disabled={isPending}>
            {isPending ? 'Submitting…' : submitLabel}
          </Button>
          <Button type="button" variant="outline" size="md" onClick={onCancel} disabled={isPending}>
            Cancel
          </Button>
        </div>
      </form>
    </Card>
  )
}

function PersonalJourney({ entityType, userId, userName, ownerField, label, stepsProp, description, cfg, def, empty, fields, startForm, startFormTitle }) {
  const queryClient = useQueryClient()
  const navigate = useNavigate()
  const queryKey = ['entity-journey-mine', entityType, userId]
  const [formOpen, setFormOpen] = useState(false)

  const { data, isLoading, isError } = useQuery({
    queryKey,
    queryFn: () => getEntities(entityType, { [ownerField]: userId }),
    refetchInterval: 8000,
  })
  const entities = unwrapEntities(data)

  const { mutate: create, isPending: isCreating, error: createError, reset } = useMutation({
    // Owner + name always win over form values.
    mutationFn: (extra = {}) => createEntity(entityType, { ...extra, [ownerField]: userId, name: userName }),
    onSuccess: () => {
      setFormOpen(false)
      return queryClient.invalidateQueries({ queryKey })
    },
  })

  const formSpecs = normalizeStartForm(startForm, def)
  const noun = def?.displayName ?? 'journey'
  const startLabel = empty.startLabel ?? `Start a ${noun}`

  // `startPath` (screen config) sends the user to an existing form instead of
  // creating an entity in place -- e.g. NHVR permits start from the
  // service-request form. Otherwise `startForm` opens the in-page form, and with
  // neither the entity is created straight away.
  const handleStart = () => {
    if (empty.startPath) {
      navigate(empty.startPath)
    } else if (formSpecs.length > 0) {
      reset()
      setFormOpen(true)
    } else {
      create()
    }
  }

  const noEntity = !isLoading && !isError && entities.length === 0 && !isCreating && !formOpen

  return (
    <div className="space-y-6">
      <div className="flex flex-col md:flex-row md:items-center justify-between gap-4">
        <div>
          <h1 className="text-2xl font-bold tracking-tight">{label ?? def?.displayNamePlural ?? 'My Journeys'}</h1>
          <p className="text-slate-500 text-sm mt-1">{description ?? `Track your active ${def?.displayName?.toLowerCase() || 'journeys'} through ${cfg.company.name}.`}</p>
        </div>
        {entities.length > 0 && !formOpen && (
          <Button variant="outline" size="sm" onClick={handleStart}>
            + {startLabel}
          </Button>
        )}
      </div>

      {formOpen && (
        <StartForm
          specs={formSpecs}
          title={startFormTitle ?? startLabel}
          submitLabel={startLabel}
          onSubmit={(body) => create(body)}
          onCancel={() => setFormOpen(false)}
          isPending={isCreating}
          error={createError}
        />
      )}

      {(isLoading || (isCreating && !formOpen)) && <p className="text-slate-500 text-sm">Loading…</p>}
      {isError && <p className="text-sm text-red-600 bg-red-50 border border-red-200 rounded-xl px-4 py-3">Couldn't load your journeys.</p>}

      {noEntity && (
        <Card className="bg-slate-50/50 border-dashed border-2 border-slate-200">
          <div className="text-center py-12 space-y-4">
            {empty.icon && <div className="text-4xl">{empty.icon}</div>}
            <div className="space-y-2">
              <h3 className="text-lg font-semibold text-slate-900">
                {empty.title ?? `No ${def?.displayNamePlural?.toLowerCase() ?? `${noun.toLowerCase()}s`} yet`}
              </h3>
              <p className="text-slate-500 max-w-sm mx-auto text-sm">
                {empty.message ?? `You don't have any active ${def?.displayNamePlural?.toLowerCase() ?? noun.toLowerCase()} with ${cfg.company?.name ?? 'us'} yet.`}
              </p>
            </div>
            <Button variant="primary" size="md" onClick={handleStart} className="px-8">
              {startLabel}
            </Button>
          </div>
        </Card>
      )}

      <div className="grid gap-4">
        {entities.map((entity) => (
          <EntityCard key={entity.id} entity={entity} def={def} stepsProp={stepsProp} label={label} fields={fields} />
        ))}
      </div>
    </div>
  )
}

function LiveBoard({ entityType, label, description, cfg, def, stepsProp, isAuthenticated, fields }) {
  const { data, isLoading, isError } = useQuery({
    queryKey: ['entity-journey-board', entityType],
    queryFn: () => getEntities(entityType),
    refetchInterval: 10_000,
  })
  const entities = unwrapEntities(data)

  return (
    <div className="space-y-6">
      <div className="flex items-end justify-between gap-3">
        <div>
          <h1 className="text-2xl font-bold tracking-tight">{label ?? def?.displayNamePlural ?? 'Journeys'}</h1>
          <p className="text-slate-500 text-sm mt-1">{description ?? `Live journey tracking through ${cfg.company.name}.`}</p>
        </div>
        {!isAuthenticated && (
          <Button to="/login" variant="primary" size="sm">Log in to track your journey</Button>
        )}
      </div>

      {isLoading && <p className="text-slate-500 text-sm">Loading…</p>}
      {isError && <p className="text-sm text-red-600 bg-red-50 border border-red-200 rounded-xl px-4 py-3">Failed to load journeys.</p>}

      {!isLoading && !isError && entities.length === 0 && (
        <Card>
          <div className="text-center py-8">
            <p className="text-slate-400">No active journeys right now.</p>
          </div>
        </Card>
      )}

      <div className="grid gap-4 md:grid-cols-2">
        {entities.map((e) => (
          <EntityCard key={e.id} entity={e} def={def} stepsProp={stepsProp} label={label} fields={fields} />
        ))}
      </div>
    </div>
  )
}

// Screen props (all optional except entityType, all industry copy):
//   ownerField -- entity field holding the signed-in user's id ("my" screen).
//   steps -- stepper states/labels (default: the def's state order).
//   fields -- entity fields shown on each card: a key, or { key, label, format }
//     (format: money | cents | number | date | relative | text; *_cents is
//     cents automatically; label defaults to the entity def's field label).
//   emptyIcon, emptyTitle, emptyMessage -- empty state for a new user.
//   startLabel -- Start button text, in the empty state and the header.
//   startPath -- route to navigate to instead of creating the entity in place.
//   startForm -- field keys (or { key, label, required, placeholder }) asked for
//     before creating: enum -> select, number -> number input, else text.
//   startFormTitle -- heading over that form (default: startLabel).
export default function EntityJourneyPage({
  entityType, label, ownerField, steps: stepsProp, description,
  emptyIcon, emptyTitle, emptyMessage, startLabel, startPath,
  fields, startForm, startFormTitle,
}) {
  const cfg = useConfig()
  const { isAuthenticated, user } = useAuth()
  const def = getEntityDef(cfg, entityType)

  const userId = user?.id
  const userName = displayName(user)
  const showPersonal = !!(ownerField && userId)

  if (showPersonal) {
    return (
      <PersonalJourney
        entityType={entityType}
        userId={userId}
        userName={userName}
        ownerField={ownerField}
        label={label}
        stepsProp={stepsProp}
        description={description}
        cfg={cfg}
        def={def}
        fields={fields}
        startForm={startForm}
        startFormTitle={startFormTitle}
        empty={{ icon: emptyIcon, title: emptyTitle, message: emptyMessage, startLabel, startPath }}
      />
    )
  }

  return (
    <LiveBoard
      entityType={entityType}
      label={label}
      description={description}
      cfg={cfg}
      def={def}
      stepsProp={stepsProp}
      fields={fields}
      isAuthenticated={isAuthenticated}
    />
  )
}
