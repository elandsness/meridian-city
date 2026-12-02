'use strict'

const axios = require('axios')
const config = require('./config')
const data = require('./data')

const client = axios.create({
  baseURL: config.TARGET_URL,
  timeout: 15_000,
  validateStatus: (s) => s < 500,
})

async function runGenericJourney(def) {
  const { entityType, config: entityDef } = def
  
  const body = data.generateEntityBody(entityType, entityDef)
  const spawnRes = await client.post(`/api/v1/entities/${entityType}`, body)
  if (!spawnRes.data || !spawnRes.data.id) {
    throw new Error(`Failed to spawn entity ${entityType}: ${JSON.stringify(spawnRes.data)}`)
  }
  const id = spawnRes.data.id
  let currentState = entityDef.initial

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
}

module.exports = { runGenericJourney }
