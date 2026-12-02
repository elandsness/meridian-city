'use strict'

const industryConfig = process.env.INDUSTRY_CONFIG ? JSON.parse(process.env.INDUSTRY_CONFIG) : {};

/** Flow ids from a config list whose entries are either strings or {id, ...}. */
function flowIds(list) {
  return (Array.isArray(list) ? list : [])
    .map(flow => (typeof flow === 'string' ? flow : flow?.id))
    .filter(Boolean)
}

// Single source of truth for which flows the bot drives. Prefer the per-industry
// Dynatrace flow list, then the browser analytics list. Checked by length, not
// truthiness: the chart default `dynatrace.flows: []` is truthy and would
// otherwise shadow analytics.flows. Note an overlay that leaves `analytics`
// alone inherits the CITY analytics flows from helm/values.yaml, which is why
// dynatrace.flows wins.
const dynatraceFlows = flowIds(industryConfig.dynatrace?.flows)
const FLOW_IDS = dynatraceFlows.length ? dynatraceFlows : flowIds(industryConfig.analytics?.flows)

module.exports = {
  PORT: parseInt(process.env.PORT || '8089', 10),
  TARGET_URL: process.env.TARGET_URL || 'http://localhost:3000',
  REQUESTS_PER_MINUTE: parseInt(process.env.REQUESTS_PER_MINUTE || '8', 10),

  FLOW_IDS,

  INDUSTRY_CONFIG: industryConfig
}
