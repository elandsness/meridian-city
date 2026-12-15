'use strict'

const axios = require('axios')
const config = require('./config')
const data = require('./data')
const { createIndustryContext } = require('./industryContext')

/**
 * Shared industry context (FR-3.3): journeys/index.js wraps every dispatch in
 * industryContext.runWithIndustry(<industry>), and the axios client below
 * stamps X-Meridian-Industry from that context on every outbound call -- so
 * the traffic the bot generates is scoped to the industry that owns the flow.
 */
const industryContext = createIndustryContext({ serviceName: 'traffic-bot' })

const client = axios.create({
  baseURL: config.TARGET_URL,
  timeout: 15_000,
  validateStatus: () => true, // statuses are handled below (503 is retryable)
})
industryContext.attachAxios(client)

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const asList = (d) => (Array.isArray(d) ? d : d?.items ?? [])

/** Rows fetched per state when only unique values (not a cap) are needed. */
const UNIQUE_SCAN_LIMIT = 200

function terminalStates(entityDef) {
  return new Set(Object.entries(entityDef.states || {})
    .filter(([, s]) => s?.terminal)
    .map(([name]) => name))
}

/**
 * Active (non-terminal) instances of an entity type, read the way the engine
 * counts them for `generator.maxActive` (TransitionScheduler.runSimpleSteadyState).
 * Queried state by state, with `limit` bounded by what's left under the cap, so
 * a type with a long terminal history costs no more than its active set.
 *
 * Returns { count, atCap, records } or null when the list can't be read (the
 * caller then fails open: creates are the bot's whole purpose).
 */
async function readActive(entityType, entityDef, maxActive) {
  const terminal = terminalStates(entityDef)
  const states = Object.keys(entityDef.states || {}).filter(s => !terminal.has(s))
  const records = []
  for (const state of states) {
    const limit = maxActive > 0 ? maxActive - records.length : UNIQUE_SCAN_LIMIT
    if (limit <= 0) break
    const res = await client.get(`/api/v1/entities/${entityType}`, { params: { state, limit } })
    if (res.status !== 200) return null
    records.push(...asList(res.data))
  }
  return { count: records.length, atCap: maxActive > 0 && records.length >= maxActive, records }
}

/** fieldName -> Set of values held by active instances, for `unique` fields. */
function usedValuesFrom(records, uniqueFields) {
  const used = {}
  for (const f of uniqueFields) {
    used[f] = new Set(records.map(r => r?.[f]).filter(v => v != null).map(String))
  }
  return used
}

/** POST a create; a 503 (required linkOnCreate target not there yet) is retried once after Retry-After. */
async function createEntity(entityType, body) {
  let res = await client.post(`/api/v1/entities/${entityType}`, body)
  if (res.status === 503) {
    const retryAfter = Math.min(Math.max(parseInt(res.headers?.['retry-after'], 10) || 5, 1), 10)
    await sleep(retryAfter * 1000)
    res = await client.post(`/api/v1/entities/${entityType}`, body)
  }
  return res
}

/**
 * One synthetic journey for an entity-backed flow: create an instance (unless the
 * type is already at its generator.maxActive), then fire whatever
 * user-triggerable transitions lead on from its initial state.
 *
 * Resolves to { skipped: reason } when nothing was created for a benign reason
 * (at cap, link target not available yet); throws on real failures.
 */
async function runGenericJourney(def) {
  const { entityType, config: entityDef } = def
  const maxActive = Number(entityDef.generator?.maxActive) || 0
  const uniqueFields = Object.entries(entityDef.fields || {})
    .filter(([, f]) => f?.unique && f.required)
    .map(([name]) => name)

  let usedValues = {}
  if (maxActive > 0 || uniqueFields.length) {
    const active = await readActive(entityType, entityDef, maxActive)
    if (active?.atCap) return { skipped: `${entityType} at maxActive (${maxActive})` }
    if (active) usedValues = usedValuesFrom(active.records, uniqueFields)
  }

  const body = data.generateEntityBody(entityType, entityDef, usedValues)
  const spawnRes = await createEntity(entityType, body)
  if (spawnRes.status === 503) {
    return { skipped: `${entityType} create unavailable (503): ${spawnRes.data?.message || spawnRes.data?.error || 'retry later'}` }
  }
  if (spawnRes.status >= 400 || !spawnRes.data?.id) {
    throw new Error(`Failed to spawn entity ${entityType} (${spawnRes.status}): ${JSON.stringify(spawnRes.data)}`)
  }
  const id = spawnRes.data.id
  let currentState = spawnRes.data.state || entityDef.initial

  // Only userTriggerable transitions can be fired via .../actions/{action};
  // timer/probability transitions are advanced by entity-engine's own
  // scheduler, so the journey ends once the entity reaches one of those.
  // Guard against cycles in the state machine.
  for (let step = 0; step < 50; step++) {
    const stateDef = entityDef.states?.[currentState]
    if (!stateDef || stateDef.terminal) break

    const transition = (entityDef.transitions || [])
      .find(t => t.from === currentState && t.userTriggerable && !t.exception)
    if (!transition) break

    const res = await client.post(`/api/v1/entities/${entityType}/${id}/actions/${transition.to}`)
    if (res.status >= 400) break
    currentState = res.data?.state || transition.to
  }
  return { created: id }
}

module.exports = { runGenericJourney, readActive, terminalStates, industryContext }
