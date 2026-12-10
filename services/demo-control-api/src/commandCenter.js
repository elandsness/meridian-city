'use strict'

/**
 * Cross-service health aggregator for the ops Command Center: "what business
 * flow data is flowing, what traffic we have going, what failure scenarios
 * are active" -- assembled live from whatever this instance's services
 * report (no local caching, no Dynatrace dependency). proxy.* calls never
 * throw (they resolve to {ok:false, ...}), so one unreachable upstream
 * degrades its own section instead of failing the whole response.
 *
 * Entity-type/record reads only hit CUSTOMER_ENTITY_SERVICE_URL: entity-engine's
 * EntityController/EntityController read path is unfiltered by ownership (see
 * EntityConfigLoader.require(), which reads allDefinitions, not the
 * ownership-filtered set), so customer-entity-service and ops-entity-service
 * return identical entity-type/record data today -- querying both would just
 * double every count.
 *
 * Failure state comes from the failure orchestrator (the single owner of what is
 * active), not from querying each service.
 */

const config = require('./config')
const proxy = require('./proxy')
const { legacyActiveScenario } = require('./routes/health')

/** Finished flows (terminal state) only count if they ended this recently, so
 * "errors" reflects what is going wrong NOW and decays once a failure stops. */
const RECENT_WINDOW_MINUTES = Math.max(1, parseInt(process.env.FLOW_RECENT_WINDOW_MINUTES || '15', 10) || 15)
/** Per-state page size. entity-engine has no count endpoint; lists are newest-first. */
const IN_FLIGHT_LIMIT = 1000
const FINISHED_LIMIT = 500

/**
 * One flow per configured entity type. A flow is IN FLIGHT only while its entity
 * sits in a non-terminal state; reaching the last step (terminal) or an exception
 * that ends the flow (terminal + is_error) takes it out of flight. Finished flows
 * are reported separately, limited to the recent window: completedCount (terminal,
 * not an error) and errorCount (terminal error, or any is_error state).
 *
 * Counted per state via `?state=` rather than from one unfiltered list: that list
 * is the newest 100 records of any state, so it mixed finished flows into "in
 * flight" and kept stale errors (e.g. from a rollout) counted indefinitely.
 *
 * entity-engine's REST API is snake_case (spring.jackson.property-naming-strategy:
 * SNAKE_CASE, per docs/API_CONVENTIONS.md) -- EntityTypeSummary's fields are
 * entity_type/display_name/display_name_plural/states{}.terminal/is_error.
 */
async function entityFlows () {
  const base = config.CUSTOMER_ENTITY_SERVICE_URL
  const typesResult = await proxy.get(`${base}/api/v1/entity-types`)
  if (!typesResult.ok) return []
  const types = Array.isArray(typesResult.data) ? typesResult.data : []
  const since = Date.now() - RECENT_WINDOW_MINUTES * 60_000

  const listState = async (entityType, state, limit) => {
    const url = `${base}/api/v1/entities/${encodeURIComponent(entityType)}` +
      `?state=${encodeURIComponent(state)}&limit=${limit}`
    const r = await proxy.get(url)
    return r.ok && Array.isArray(r.data) ? r.data : []
  }
  const endedRecently = (record) => {
    const t = Date.parse(record.state_entered_at || record.updated_at || record.created_at || '')
    return Number.isFinite(t) && t >= since
  }

  return Promise.all(types.map(async (type) => {
    const entityType = type.entity_type
    const states = Object.entries(type.states ?? {})

    const counted = await Promise.all(states.map(async ([state, def]) => {
      if (!def?.terminal) {
        const n = (await listState(entityType, state, IN_FLIGHT_LIMIT)).length
        return { state, inFlight: n, errors: def?.is_error ? n : 0, completed: 0 }
      }
      const n = (await listState(entityType, state, FINISHED_LIMIT)).filter(endedRecently).length
      return { state, inFlight: 0, errors: def.is_error ? n : 0, completed: def.is_error ? 0 : n }
    }))

    const byState = {}
    let total = 0
    let errorCount = 0
    let completedCount = 0
    for (const c of counted) {
      if (c.inFlight > 0) byState[c.state] = c.inFlight
      total += c.inFlight
      errorCount += c.errors
      completedCount += c.completed
    }
    return {
      entityType,
      label: type.display_name_plural || type.display_name || entityType,
      total,
      byState,
      errorCount,
      completedCount,
      windowMinutes: RECENT_WINDOW_MINUTES,
    }
  }))
}

/** Journey-shaped flows (passenger/flight "My Journey" data) from journey-service. */
async function journeyFlows () {
  const result = await proxy.get(`${config.JOURNEY_SERVICE_URL}/api/v1/journeys`)
  if (!result.ok) return []
  const journeys = Array.isArray(result.data) ? result.data : result.data?.journeys ?? []

  // journey-service statuses are config-defined (and often UPPERCASE) with no
  // terminal flag, so "finished" is recognized by name. Finished journeys are
  // not in flight; ended-in-error ones count as errors.
  const ERROR_STATUSES = new Set(['cancelled', 'canceled', 'offloaded', 'failed', 'lost'])
  const DONE_STATUSES = new Set(['completed', 'complete', 'arrived', 'departed', 'delivered', 'closed', 'resolved', 'done'])

  const byType = {}
  for (const j of journeys) {
    const entityType = j.entityType || j.entity_type || 'journey'
    const bucket = byType[entityType] ??= {
      entityType, label: entityType, total: 0, byState: {}, errorCount: 0, completedCount: 0,
    }
    const state = j.status || 'unknown'
    const key = String(state).toLowerCase()
    if (ERROR_STATUSES.has(key)) { bucket.errorCount += 1; continue }
    if (DONE_STATUSES.has(key)) { bucket.completedCount += 1; continue }
    bucket.total += 1
    bucket.byState[state] = (bucket.byState[state] || 0) + 1
  }
  return Object.values(byType)
}

async function trafficStatus () {
  const result = await proxy.get(`${config.TRAFFIC_BOT_URL}/api/v1/status`)
  if (result.ok) return result.data
  return { running: false, source: 'unreachable' }
}

/**
 * Legacy `faultGates` shape the current Command Center renders
 * ({ <service>: { <label>: { enabled, rate } } }), derived from the fired
 * actions of every active failure. Kept until plan phase G5 moves the page
 * onto `active_failures`.
 */
function legacyFaultGates (orchestrator) {
  const bySource = {}
  for (const target of Object.keys(orchestrator.targetUrls)) {
    for (const spec of orchestrator.desiredFor(target)) {
      const labels = spec.type === 'business_exception'
        ? (spec.params?.exceptions === '*' ? ['all business exceptions'] : spec.params?.exceptions ?? [])
        : [spec.type]
      for (const label of labels) {
        (bySource[target] ??= {})[`${spec.failure_id}: ${label}`] = { enabled: true, rate: spec.rate }
      }
    }
  }
  return bySource
}

/**
 * @param {import('./failures/orchestrator').FailureOrchestrator} orchestrator
 */
async function getCommandCenterStatus (orchestrator) {
  const [entity, journey, traffic] = await Promise.all([
    entityFlows(),
    journeyFlows(),
    trafficStatus(),
  ])
  const active = orchestrator.listActive()

  return {
    flows: [...entity, ...journey],
    traffic,
    active_failures: active,
    scenario: legacyActiveScenario(active),
    faultGates: legacyFaultGates(orchestrator),
  }
}

module.exports = { getCommandCenterStatus }
