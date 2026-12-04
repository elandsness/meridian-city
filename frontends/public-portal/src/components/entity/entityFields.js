// Config-driven field display + start-form helpers shared by entity-journey cards
// and the track-by-reference home module. Generic: everything comes from the
// screen's `fields` / `startForm` props and the entity def's `fields` map.
import { formatCents, timeAgo } from '../../lib/format.js'

// Built-in (non-`data`) keys every entity response carries.
const BUILTIN_LABELS = {
  id: 'reference',
  state: 'status',
  created_at: 'started',
  updated_at: 'last update',
  state_entered_at: 'in this step since',
  next_transition_at: 'next update',
}
const BUILTIN_FORMATS = {
  created_at: 'date',
  updated_at: 'date',
  state_entered_at: 'relative',
  next_transition_at: 'relative',
}

function capitalize(s) {
  return s ? s.charAt(0).toUpperCase() + s.slice(1) : s
}

// `fields` entries are a field key ("merchant") or { key, label?, format? }.
// format: money (whole units; auto when the def label ends in "($)"), cents
// (auto for *_cents), number, date, relative (time until/since), text. Unknown keys are kept: the value
// may still come from `links` or a built-in.
export function normalizeFieldSpecs(fields, def) {
  if (!Array.isArray(fields)) return []
  return fields
    .map((f) => (typeof f === 'string' ? { key: f } : f))
    .filter((f) => f && typeof f.key === 'string' && f.key)
    .map((f) => {
      const fieldDef = def?.fields?.[f.key]
      let label = f.label ?? fieldDef?.label ?? BUILTIN_LABELS[f.key] ?? f.key.replace(/_cents$/, '').replace(/_/g, ' ')
      let format = f.format ?? BUILTIN_FORMATS[f.key]
      if (!format && f.key.endsWith('_cents')) format = 'cents'
      // A def label like "amount ($)" already says it's whole-unit money: format
      // it as such and drop the now-redundant "($)" from the label.
      if (/\s*\(\$\)$/.test(label)) {
        if (!format) format = 'money'
        label = label.replace(/\s*\(\$\)$/, '')
      }
      if (!format && fieldDef?.type === 'number') format = 'number'
      if (!format && fieldDef?.type === 'date') format = 'date'
      return { key: f.key, label: capitalize(label), format: format ?? 'text' }
    })
}

function relative(ts) {
  const t = new Date(ts).getTime()
  if (Number.isNaN(t)) return null
  const diff = t - Date.now()
  if (diff <= 0) return timeAgo(ts)
  const mins = Math.round(diff / 60000)
  if (mins < 1) return 'any moment'
  if (mins < 60) return `in ~${mins} min`
  const hrs = Math.round(mins / 60)
  if (hrs < 24) return `in ~${hrs} h`
  return new Date(ts).toLocaleDateString()
}

// Returns a display string, or null when the instance has no value (callers
// skip null rows rather than printing "undefined").
export function formatFieldValue(entity, spec, def) {
  const raw = spec.key === 'state'
    ? (def?.states?.[entity?.state]?.label ?? entity?.state)
    : (entity?.[spec.key] ?? entity?.links?.[spec.key])
  if (raw == null || raw === '') return null
  switch (spec.format) {
    case 'cents':
      return formatCents(raw)
    case 'money': {
      const n = Number(raw)
      return Number.isFinite(n)
        ? n.toLocaleString(undefined, { style: 'currency', currency: 'USD', maximumFractionDigits: 2 })
        : String(raw)
    }
    case 'number': {
      const n = Number(raw)
      return Number.isFinite(n) ? n.toLocaleString() : String(raw)
    }
    case 'date': {
      const d = new Date(raw)
      return Number.isNaN(d.getTime()) ? String(raw) : d.toLocaleString()
    }
    case 'relative':
      return relative(raw) ?? String(raw)
    default:
      return Array.isArray(raw) ? raw.join(', ') : String(raw)
  }
}

// `startForm` entries are a field key ("product") or { key, label?, required? }.
// The input follows the entity def's field type: enum -> select of its values,
// number -> numeric input, anything else -> text. ref/password/list fields are
// dropped: a customer can't type those sensibly.
export function normalizeStartForm(startForm, def) {
  if (!Array.isArray(startForm)) return []
  return startForm
    .map((f) => (typeof f === 'string' ? { key: f } : f))
    .filter((f) => f && typeof f.key === 'string' && f.key)
    .map((f) => {
      const fieldDef = def?.fields?.[f.key] ?? {}
      const type = fieldDef.type ?? 'string'
      return {
        key: f.key,
        label: capitalize(f.label ?? fieldDef.label ?? f.key.replace(/_/g, ' ')),
        kind: type === 'enum' && Array.isArray(fieldDef.values) ? 'enum' : type === 'number' ? 'number' : type,
        values: fieldDef.values ?? [],
        required: f.required ?? !!fieldDef.required,
        placeholder: f.placeholder,
      }
    })
    .filter((f) => !['ref', 'password', 'list', 'boolean'].includes(f.kind))
}

// Turn the form's string state into a create body: numbers as numbers, blanks
// omitted so the engine's generator hints fill them.
export function startFormBody(specs, values) {
  const body = {}
  for (const s of specs) {
    const v = values[s.key]
    if (v == null || v === '') continue
    if (s.kind === 'number') {
      const n = Number(v)
      if (Number.isFinite(n)) body[s.key] = n
    } else {
      body[s.key] = v
    }
  }
  return body
}
