'use strict'

/**
 * Which fault types each target service's fault agent supports.
 *
 * This is the contract the agents implement (docs/plans: "Capability matrix").
 * It is used to (a) resolve `optionsFrom: services` selects, (b) mark a failure
 * unavailable when it asks a service for a fault type it can't do. The live
 * truth is each agent's own `GET /admin/faults` -> `capabilities`; an agent that
 * doesn't support a type REJECTS that spec and the rejection is surfaced per target.
 *
 * The Helm chart mounts helm/files/fault-capabilities.json at FAULT_CAPABILITIES_PATH;
 * the built-in copy below is the fallback (local dev) and must stay identical.
 */

const fs = require('fs')

const HTTP = ['latency', 'http_error', 'exception']
const DB = ['db_error', 'db_unavailable']
const LEAK = 'memory_leak'

// Must equal helm/files/fault-capabilities.json (test/capabilities.test.js enforces it).
const DEFAULT_CAPABILITIES = Object.freeze({
  'api-gateway': [...HTTP, LEAK],
  'customer-entity-service': [...HTTP, ...DB, LEAK, 'business_exception'],
  'ops-entity-service': [...HTTP, ...DB, LEAK, 'business_exception'],
  'identity-service': [...HTTP, ...DB, LEAK],
  'workflow-service': [...HTTP, ...DB, LEAK],
  'transaction-service': [...HTTP, ...DB, LEAK],
  'journey-service': [...HTTP, ...DB, LEAK],
  'routing-service': [...HTTP, LEAK],
  'analytics-service': [...HTTP, ...DB, LEAK],
  'ai-service': [...HTTP, ...DB, LEAK, 'llm_latency'],
  'notification-service': [...HTTP, ...DB, LEAK],
  'news-ticker-service': [...HTTP, LEAK],
  'weather-service': [...HTTP, LEAK],
  'movement-service': [...HTTP, LEAK],
  'iot-simulator': [...HTTP, LEAK, 'iot_anomaly'],
})

const FAULT_TYPES = Object.freeze([...HTTP, ...DB, LEAK, 'llm_latency', 'iot_anomaly', 'business_exception'])

function loadCapabilities (path = process.env.FAULT_CAPABILITIES_PATH) {
  if (path && fs.existsSync(path)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(path, 'utf8'))
      const services = parsed.services ?? parsed
      return Object.fromEntries(Object.entries(services).map(([k, v]) => [k, Array.isArray(v) ? v : v.capabilities ?? []]))
    } catch (err) {
      console.error(`[failures] could not read ${path}: ${err.message} -- using built-in capability matrix`)
    }
  }
  return { ...DEFAULT_CAPABILITIES }
}

module.exports = { DEFAULT_CAPABILITIES, FAULT_TYPES, loadCapabilities }
