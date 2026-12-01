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

/** One flow per configured entity type, with a volume + state-bucket breakdown.
 * entity-engine's REST API is snake_case (spring.jackson.property-naming-strategy:
 * SNAKE_CASE, per docs/API_CONVENTIONS.md) -- EntityTypeSummary's fields are
 * entity_type/display_name/display_name_plural/states[].is_error. */
async function entityFlows () {
  const typesResult = await proxy.get(`${config.CUSTOMER_ENTITY_SERVICE_URL}/api/v1/entity-types`)
  if (!typesResult.ok) return []
  const types = Array.isArray(typesResult.data) ? typesResult.data : []

  const perType = await Promise.all(types.map(async (type) => {
    const entityType = type.entity_type
    const listResult = await proxy.get(`${config.CUSTOMER_ENTITY_SERVICE_URL}/api/v1/entities/${encodeURIComponent(entityType)}`)
    const records = listResult.ok && Array.isArray(listResult.data) ? listResult.data : []
    const byState = {}
    let errorCount = 0
    for (const record of records) {
      const state = record.state || 'unknown'
      byState[state] = (byState[state] || 0) + 1
      if (type.states?.[state]?.is_error) errorCount += 1
    }
    return {
      entityType,
      label: type.display_name_plural || type.display_name || entityType,
      total: records.length,
      byState,
      errorCount,
    }
  }))

  return perType
}

/** Journey-shaped flows (passenger/flight "My Journey" data) from journey-service. */
async function journeyFlows () {
  const result = await proxy.get(`${config.JOURNEY_SERVICE_URL}/api/v1/journeys`)
  if (!result.ok) return []
  const journeys = Array.isArray(result.data) ? result.data : result.data?.journeys ?? []

  const byType = {}
  for (const j of journeys) {
    const entityType = j.entityType || j.entity_type || 'journey'
    const bucket = byType[entityType] ??= {
      entityType, label: entityType, total: 0, byState: {}, errorCount: 0,
    }
    bucket.total += 1
    const state = j.status || 'unknown'
    bucket.byState[state] = (bucket.byState[state] || 0) + 1
    if (state === 'cancelled' || state === 'offloaded' || state === 'failed') bucket.errorCount += 1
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
