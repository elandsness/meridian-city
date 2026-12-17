'use strict'

const config = require('../config')
const proxy = require('../proxy')
const { getTrafficState } = require('../state')
const { industryHeaders } = require('../industry-headers')

/**
 * The most recently started active failure, in the legacy `active_scenario`
 * shape the current ops-dashboard reads (kept until plan phase G5).
 */
function legacyActiveScenario (active) {
  if (!active.length) return null
  const latest = active[active.length - 1]
  return { id: latest.id, name: latest.name, params: latest.params, started_at: latest.started_at }
}

/**
 * @param {import('fastify').FastifyInstance} fastify
 */
async function healthRoutes (fastify) {
  const { orchestrator } = fastify.failures

  fastify.get('/health', async (_request, reply) => {
    const active = orchestrator.listActive()
    return reply.send({
      status: 'ok',
      service: 'demo-control-api',
      active_faults: active.length > 0,
      active_failures: active.map((f) => f.id),
      active_scenario: legacyActiveScenario(active)?.name ?? null,
    })
  })

  fastify.get('/api/v1/status', async (request, reply) => {
    const active = orchestrator.listActive()
    // Legacy IoT fault gates stay visible until iot_anomaly moves onto /admin/faults.
    // Forward the caller's industry: gates are keyed (industry, device-type), so
    // an unforwarded header would report only the default industry's gates.
    const iotFaultGates = await proxy.get(`${config.IOT_SIMULATOR_URL}/api/v1/iot/fault-gates`, undefined, industryHeaders(request))
    return reply.send({
      service: 'demo-control-api',
      active_faults: active.length > 0,
      active_failures: active,
      active_scenario: legacyActiveScenario(active),
      iot_fault_gates: iotFaultGates.ok ? iotFaultGates.data?.gates ?? {} : {},
      traffic: getTrafficState(),
    })
  })
}

module.exports = healthRoutes
module.exports.legacyActiveScenario = legacyActiveScenario
