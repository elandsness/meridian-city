'use strict'

const config = require('./config')

/** Flow ids are often kebab-case (`service-request`), entity types snake_case. */
const normalize = (s) => String(s).toLowerCase().replace(/-/g, '_')

/**
 * Entity type that drives a flow: an exact (normalized) match first, then the
 * LONGEST entity type the flow id starts with -- so `passenger_request` maps to
 * its own entity, not to `passenger`.
 */
function entityTypeFor(flowId, entities) {
  const id = normalize(flowId)
  const types = Object.keys(entities).filter(t => entities[t])
  const exact = types.find(t => normalize(t) === id)
  if (exact) return exact
  return types
    .filter(t => id.startsWith(normalize(t)))
    .sort((a, b) => b.length - a.length)[0]
}

function definitionFor(entityType, entityDef) {
  return {
    entityType,
    name: entityDef.displayName || entityType,
    weight: 25,
    config: entityDef,
  }
}

function resolveDefinitionsFor (industryCfg, flowIdList) {
  const entities = industryCfg?.entities || {}
  const definitions = {}

  ;(flowIdList || []).forEach(flowId => {
    const entityType = entityTypeFor(flowId, entities)
    if (entityType) {
      definitions[flowId] = definitionFor(entityType, entities[entityType])
    } else {
      console.warn(`[journeyDefinitions] No entity found to drive flow: ${flowId}`)
    }
  })

  // No configured flow maps to an entity: drive every entity type with an
  // initial state rather than sitting "running" with nothing to do.
  if (Object.keys(definitions).length === 0) {
    Object.entries(entities).forEach(([entityType, entityDef]) => {
      if (entityDef?.initial) definitions[entityType] = definitionFor(entityType, entityDef)
    })
  }

  return definitions
}

/** The install-time (env bootstrap) definitions -- kept for the legacy export. */
const JOURNEY_DEFINITIONS = resolveDefinitionsFor(config.INDUSTRY_CONFIG, config.FLOW_IDS)

module.exports = {
  JOURNEY_DEFINITIONS,
  /** Per-industry definitions (FR-6.1: one generator loop set per industry). */
  definitionsFor: resolveDefinitionsFor
}
