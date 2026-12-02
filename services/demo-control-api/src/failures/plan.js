'use strict'

/**
 * Expand a catalog failure + operator params into concrete, per-target fault
 * specs (the exact objects PUT to each agent's /admin/faults), and compute the
 * conflict keys used to reject overlapping failures.
 */

const { FailureError } = require('./errors')
const { FAULT_TYPES } = require('./capabilities')
const { substitute } = require('./params')

const DOMAIN_SERVICES = Object.freeze({
  customer: 'customer-entity-service',
  ops: 'ops-entity-service',
})

/** Stable JSON (sorted keys, null/undefined dropped) for match comparison. */
function stableStringify (value) {
  if (value === null || value === undefined) return ''
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`
  if (typeof value === 'object') {
    const keys = Object.keys(value).filter((k) => value[k] !== null && value[k] !== undefined).sort()
    return `{${keys.map((k) => `${JSON.stringify(k)}:${stableStringify(value[k])}`).join(',')}}`
  }
  return JSON.stringify(value)
}

function compactMatch (match) {
  if (!match || typeof match !== 'object') return null
  const out = Object.fromEntries(Object.entries(match).filter(([, v]) => v !== null && v !== undefined && v !== ''))
  return Object.keys(out).length ? out : null
}

function clampRate (rate) {
  const n = rate === undefined || rate === null ? 1 : Number(rate)
  if (!Number.isFinite(n)) throw new FailureError(422, `rate must be a number (got ${JSON.stringify(rate)})`)
  return Math.min(1, Math.max(0, n))
}

/** Normalize a catalog entry's steps: [{at, actions}], ascending by `at`. */
function normalizeSteps (def) {
  const steps = Array.isArray(def.steps) ? def.steps : (Array.isArray(def.actions) ? [{ at: 0, actions: def.actions }] : [])
  return steps
    .map((s) => ({ at: Math.max(0, Number(s?.at) || 0), actions: Array.isArray(s?.actions) ? s.actions : [] }))
    .sort((a, b) => a.at - b.at)
}

/** Split a business_exception's names across the entity services that own them. */
function businessTargets (names, ctx) {
  const byService = new Map()
  if (names === '*') {
    for (const info of ctx.exceptions.values()) {
      const svc = DOMAIN_SERVICES[info.domain]
      if (svc) byService.set(svc, '*')
    }
    if (!byService.size) throw new FailureError(422, 'This industry config declares no business exceptions (no transition has `exception:`)')
    return byService
  }
  const missing = names.filter((n) => !ctx.exceptions.has(n))
  if (missing.length) throw new FailureError(422, `Unknown business exception(s): ${missing.join(', ')}`)
  for (const n of names) {
    const svc = DOMAIN_SERVICES[ctx.exceptions.get(n).domain]
    if (!svc) throw new FailureError(422, `Business exception "${n}" belongs to an entity with no customer/ops domain`)
    if (!byService.has(svc)) byService.set(svc, [])
    byService.get(svc).push(n)
  }
  return byService
}

function normalizeExceptionNames (raw) {
  if (raw === '*' || (Array.isArray(raw) && raw.includes('*'))) return '*'
  const list = (Array.isArray(raw) ? raw : (raw ? [raw] : [])).map(String).filter(Boolean)
  if (!list.length) throw new FailureError(422, 'business_exception needs params.exceptions (a list of names or "*")')
  return [...new Set(list)]
}

/**
 * @param {string} failureId
 * @param {object} def          catalog entry
 * @param {object} values       resolved operator params
 * @param {object[]} decls      resolved param declarations
 * @param {{targets: object, capabilities: object, exceptions: Map}} ctx
 * @returns {{steps: {at:number, actions:object[]}[], targets: string[]}}
 */
function buildPlan (failureId, def, values, decls, ctx) {
  const steps = normalizeSteps(def)
  if (!steps.length || steps.every((s) => !s.actions.length)) {
    throw new FailureError(422, `Failure "${failureId}" declares no actions`)
  }
  const targets = new Set()

  const out = steps.map((step, si) => {
    const actions = []
    step.actions.forEach((rawAction, ai) => {
      const a = substitute(rawAction ?? {}, values, decls)
      const type = a.type
      if (!FAULT_TYPES.includes(type)) throw new FailureError(422, `Unknown fault type "${type}" in step ${si} action ${ai}`)
      const rate = clampRate(a.rate)
      const params = { ...(a.params ?? {}) }
      const match = compactMatch(a.match)
      const baseId = `${failureId}:${si}:${ai}`

      let perTarget
      if (type === 'business_exception') {
        const names = normalizeExceptionNames(params.exceptions ?? params.exception)
        delete params.exception
        perTarget = [...businessTargets(names, ctx)].map(([svc, svcNames]) => [svc, { ...params, exceptions: svcNames, salt: params.salt ?? failureId }])
      } else if (type === 'iot_anomaly') {
        if (ctx.iotEnabled === false) throw new FailureError(422, 'IoT is disabled for this industry (industry.iot.enabled: false)')
        if (!params.device_type) throw new FailureError(422, 'iot_anomaly needs params.device_type')
        perTarget = [[a.target || 'iot-simulator', params]]
      } else {
        if (!a.target) throw new FailureError(422, `Step ${si} action ${ai} (${type}) has no target`)
        perTarget = [[String(a.target), params]]
      }

      for (const [target, p] of perTarget) {
        if (!ctx.targets[target]) throw new FailureError(422, `Target "${target}" is not deployed in this instance`)
        const caps = ctx.capabilities[target] ?? []
        if (!caps.includes(type)) throw new FailureError(422, `Target "${target}" does not support fault type "${type}"`)
        targets.add(target)
        actions.push({
          id: perTarget.length > 1 ? `${baseId}:${target}` : baseId,
          failure_id: failureId,
          target,
          type,
          rate,
          match,
          params: p,
        })
      }
    })
    return { at: step.at, actions }
  })

  return { steps: out, targets: [...targets] }
}

/** Conflict keys for one concrete action. */
function conflictKeys (action) {
  const { target, type, params = {}, match } = action
  if (type === 'business_exception') {
    const names = params.exceptions === '*' ? ['*'] : params.exceptions
    return names.map((n) => ({ target, type, sub: n }))
  }
  if (type === 'iot_anomaly') {
    return [{ target, type, sub: `${params.device_type ?? '*'}|${params.metric ?? '*'}` }]
  }
  if (type === 'memory_leak' || type === 'llm_latency') return [{ target, type, sub: '' }]
  return [{ target, type, sub: stableStringify(match) }]
}

function keysConflict (a, b) {
  if (a.target !== b.target || a.type !== b.type) return false
  if (a.sub === b.sub) return true
  return a.type === 'business_exception' && (a.sub === '*' || b.sub === '*')
}

/** All conflict keys of a plan, across every step (fired or not). */
function planConflictKeys (plan) {
  return plan.steps.flatMap((s) => s.actions.flatMap(conflictKeys))
}

module.exports = { buildPlan, planConflictKeys, keysConflict, normalizeSteps, stableStringify, DOMAIN_SERVICES }
