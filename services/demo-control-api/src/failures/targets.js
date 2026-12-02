'use strict'

/**
 * Fault-agent base URLs per target service.
 *
 * Preferred: FAULT_TARGETS env = JSON {"<service>": "http://<service>:<port>"},
 * rendered by Helm for ENABLED services only. Fallback (until that wiring
 * lands / for local dev): the per-service URLs this API already had.
 */

function loadTargets (env = process.env, config = require('../config')) {
  if (env.FAULT_TARGETS) {
    try {
      const parsed = JSON.parse(env.FAULT_TARGETS)
      if (parsed && typeof parsed === 'object') {
        return Object.fromEntries(Object.entries(parsed).filter(([, url]) => typeof url === 'string' && url))
      }
    } catch (err) {
      console.error(`[failures] FAULT_TARGETS is not valid JSON (${err.message}) -- falling back to per-service URLs`)
    }
  }
  const fallback = {
    'ai-service': config.AI_SERVICE_URL,
    'analytics-service': config.ANALYTICS_SERVICE_URL,
    'iot-simulator': config.IOT_SIMULATOR_URL,
    'journey-service': config.JOURNEY_SERVICE_URL,
    'customer-entity-service': config.CUSTOMER_ENTITY_SERVICE_URL,
    'ops-entity-service': config.OPS_ENTITY_SERVICE_URL,
  }
  return Object.fromEntries(Object.entries(fallback).filter(([, url]) => !!url))
}

module.exports = { loadTargets }
