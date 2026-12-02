'use strict'

/**
 * The failure catalog: `industry.failures.catalog` from the mounted industry
 * config (OOTB entries live in helm/values.yaml; overlays add their own or
 * null one out). Resolves `optionsFrom` selects and computes availability.
 */

const { buildPlan, normalizeSteps } = require('./plan')
const { resolveParams, paramRef } = require('./params')
const { FailureError } = require('./errors')

const CATEGORIES = ['application', 'database', 'business', 'infrastructure', 'iot']

/** name -> { entityType, domain } for every `exception:` transition. */
function collectExceptions (entities = {}) {
  const out = new Map()
  for (const [entityType, def] of Object.entries(entities || {})) {
    if (!def) continue
    for (const t of def.transitions || []) {
      if (t?.exception && !out.has(t.exception)) out.set(t.exception, { entityType, domain: def.domain })
    }
  }
  return out
}

function iotDeviceTypes (iot) {
  if (iot?.enabled === false) return []
  const list = iot?.deviceTypes
  if (Array.isArray(list)) return list.map((d) => d?.type).filter(Boolean)
  if (list && typeof list === 'object') return Object.keys(list)
  return []
}

/** Fault types of the actions whose `target` is "$<paramName>". */
function typesTargetedByParam (def, paramName) {
  const types = new Set()
  for (const step of normalizeSteps(def)) {
    for (const a of step.actions) if (paramRef(a?.target) === paramName && a?.type) types.add(a.type)
  }
  return [...types]
}

class Catalog {
  /**
   * @param {object} industryConfig  the parsed industry config (the `industry` block)
   * @param {{targets: object, capabilities: object}} env
   */
  constructor (industryConfig = {}, { targets = {}, capabilities = {} } = {}) {
    this.industry = industryConfig || {}
    this.targets = targets
    this.capabilities = capabilities
    this.exceptions = collectExceptions(this.industry.entities)
    const raw = this.industry.failures?.catalog ?? {}
    this.defs = new Map(Object.entries(raw).filter(([, def]) => def && typeof def === 'object'))
  }

  get ctx () {
    return {
      targets: this.targets,
      capabilities: this.capabilities,
      exceptions: this.exceptions,
      iotEnabled: this.industry.iot?.enabled !== false,
    }
  }

  has (id) { return this.defs.has(id) }

  get (id) {
    const def = this.defs.get(id)
    if (!def) throw new FailureError(404, `Unknown failure "${id}"`)
    return def
  }

  /** Param declarations with select options made concrete. */
  resolveDecls (id) {
    const def = this.get(id)
    return (def.params || []).map((p) => {
      const decl = { type: 'number', ...p }
      if (decl.type !== 'select') return decl
      let options = Array.isArray(p.options) ? p.options.map(String) : null
      if (!options && p.optionsFrom === 'services') {
        const types = typesTargetedByParam(def, p.name)
        options = Object.keys(this.targets).filter((svc) => types.every((t) => (this.capabilities[svc] ?? []).includes(t)))
      } else if (!options && p.optionsFrom === 'iotDeviceTypes') {
        options = iotDeviceTypes(this.industry.iot)
      } else if (!options && p.optionsFrom === 'exceptions') {
        options = [...this.exceptions.keys()]
      }
      options = options ?? []
      const fallback = options.includes(String(p.default)) ? String(p.default) : options[0]
      return { ...decl, options, default: fallback }
    })
  }

  /** Plan for the given operator input (throws FailureError on any problem). */
  plan (id, input = {}) {
    const def = this.get(id)
    const decls = this.resolveDecls(id)
    const values = resolveParams(decls, input)
    return { def, decls, values, plan: buildPlan(id, def, values, decls, this.ctx) }
  }

  availability (id) {
    try {
      this.plan(id, {})
      return { available: true, unavailable_reason: null }
    } catch (err) {
      return { available: false, unavailable_reason: err.message }
    }
  }

  clearConfig (id) {
    const c = this.get(id).clear || {}
    const min = Number.isFinite(Number(c.min)) ? Number(c.min) : 1
    const max = Number.isFinite(Number(c.max)) ? Number(c.max) : 60
    const minutes = Math.min(max, Math.max(min, Number(c.minutes) || 10))
    return { mode: c.mode === 'auto' ? 'auto' : 'manual', minutes, min, max }
  }

  /**
   * Services a failure always hits regardless of operator input: literal targets in
   * config plus auto-routed ones (business_exception -> the entity service owning the
   * exception, iot_anomaly -> iot-simulator). Param-driven targets ("$target") are
   * excluded -- the operator picks those. Empty when the failure is unavailable.
   */
  fixedTargets (id) {
    let plan
    try {
      plan = this.plan(id, {}).plan
    } catch {
      return []
    }
    const raw = normalizeSteps(this.get(id))
    const out = new Set()
    plan.steps.forEach((step, si) => {
      for (const a of step.actions) {
        const ai = Number(a.id.split(':')[2])
        if (!paramRef(raw[si]?.actions?.[ai]?.target)) out.add(a.target)
      }
    })
    return [...out]
  }

  /** Catalog entry as returned by GET /api/v1/failures. */
  describe (id) {
    const def = this.get(id)
    const steps = normalizeSteps(def)
    return {
      id,
      name: def.name || id,
      description: def.description || '',
      category: CATEGORIES.includes(def.category) ? def.category : 'application',
      params: this.resolveDecls(id),
      clear: this.clearConfig(id),
      ...this.availability(id),
      fixed_targets: this.fixedTargets(id),
      steps_summary: steps.map((s) => ({ at: s.at, actions: s.actions.map((a) => ({ type: a?.type, target: a?.target ?? null })) })),
    }
  }

  list () {
    return [...this.defs.keys()].map((id) => this.describe(id))
  }
}

module.exports = { Catalog, collectExceptions, CATEGORIES }
