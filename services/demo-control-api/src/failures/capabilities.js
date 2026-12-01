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
 * Override with FAULT_CAPABILITIES_PATH (a JSON file of the same shape) --
 * the Helm chart will mount helm/files/fault-capabilities.json there.
 */

const fs = require('fs')

const HTTP = ['latency', 'http_error', 'exception']
const DB = ['db_error', 'db_unavailable']

const DEFAULT_CAPABILITIES = Object.freeze({
  'api-gateway': [...HTTP],
  'customer-entity-service': [...HTTP, ...DB, 'business_exception', 'memory_leak'],
  'ops-entity-service': [...HTTP, ...DB, 'business_exception', 'memory_leak'],
  'identity-service': [...HTTP, ...DB, 'memory_leak'],
  'workflow-service': [...HTTP, ...DB, 'memory_leak'],
  'transaction-service': [...HTTP, ...DB, 'memory_leak'],
  'journey-service': [...HTTP, ...DB, 'memory_leak'],
  'routing-service': [...HTTP, 'memory_leak'],
  'analytics-service': [...HTTP, ...DB, 'memory_leak'],
  'ai-service': [...HTTP, ...DB, 'llm_latency', 'memory_leak'],
  'notification-service': [...HTTP, ...DB],
  'news-ticker-service': [...HTTP],
  'weather-service': [...HTTP],
  'movement-service': [...HTTP],
  'iot-simulator': [...HTTP, 'iot_anomaly'],
})

const FAULT_TYPES = Object.freeze([...HTTP, ...DB, 'memory_leak', 'llm_latency', 'iot_anomaly', 'business_exception'])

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
