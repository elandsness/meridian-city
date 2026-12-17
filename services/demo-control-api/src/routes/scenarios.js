'use strict'

/**
 * DEPRECATED compatibility shim: the legacy /api/v1/scenarios/* contract the
 * current ops-dashboard (and any external `x-demo-api-key` trigger scripts)
 * still call, served by the config-driven failure orchestrator.
 *
 * Remove once the ops-dashboard moves to /api/v1/failures/* (plan phase G5).
 *
 * Legacy shape differences handled here:
 *   - list:  { scenarios: [{ id, name, description, params (number + select), fixed_targets, clear }] }
 *   - start: flat body { ...params, clear_mode, clear_minutes }
 *   - "the active scenario" = the most recently started failure (the old UI
 *     showed one at a time); DELETE /active stops ALL active failures.
 */

const { sendError } = require('./failures')
const { clearAllFaultGates } = require('../iotOps')
const { industryHeaders } = require('../industry-headers')

function legacyActive (orchestrator, ctx) {
  const items = orchestrator.listActive(ctx)
  if (!items.length) return null
  const latest = items[items.length - 1]
  return {
    id: latest.id,
    name: latest.name,
    params: { ...latest.params, clear_mode: latest.clear_mode, clear_minutes: latest.clear_minutes },
    started_at: latest.started_at,
  }
}

/**
 * @param {import('fastify').FastifyInstance} fastify
 */
async function scenarioRoutes (fastify) {
  const { resolver, orchestrator } = fastify.failures
  // Same per-industry resolution as the /failures routes (the shim serves the
  // same orchestrator; X-Meridian-Industry picks the catalog + active view).
  const ctxOf = (request) => resolver.resolve(request.headers['x-meridian-industry'])

  fastify.get('/api/v1/scenarios', async (request) => {
    const { catalog } = await ctxOf(request)
    return {
      scenarios: catalog.list()
        .filter((f) => f.available)
        .map((f) => ({
          id: f.id,
          name: f.name,
          description: f.description,
          params: f.params,
          fixed_targets: f.fixed_targets,
          clear: f.clear,
        })),
    }
  })

  fastify.get('/api/v1/scenarios/active', async (request) => {
    const ctx = await ctxOf(request)
    return { active: legacyActive(orchestrator, ctx) }
  })

  fastify.post('/api/v1/scenarios/:id/start', async (request, reply) => {
    const { clear_mode: clearMode, clear_minutes: clearMinutes, ...params } = request.body || {}
    try {
      const ctx = await ctxOf(request)
      const active = await orchestrator.start(request.params.id, { params, clear_mode: clearMode, clear_minutes: clearMinutes }, ctx)
      return reply.send({ ok: true, scenario: active.id, active })
    } catch (err) {
      return sendError(reply, err)
    }
  })

  fastify.delete('/api/v1/scenarios/active', async (request) => {
    const ctx = await ctxOf(request)
    const ids = orchestrator.listActive(ctx).map((f) => f.id)
    for (const id of ids) await orchestrator.stop(id, ctx).catch(() => {})
    return ids.length ? { reset: true, cleared: ids } : { reset: true, message: 'no active scenario' }
  })

  // Nuclear reset: every failure + every target agent + the iot-simulator's
  // legacy per-device-type fault gates (still the IoT fault path until the
  // iot_anomaly agent type lands).
  fastify.post('/api/v1/scenarios/reset-all', async (request) => {
    const ctx = await ctxOf(request)
    const result = await orchestrator.resetAll(ctx)
    const gateReset = await clearAllFaultGates(industryHeaders(request)).catch(() => ({ ok: false, cleared: [] }))
    return { reset: true, ...result, iot_fault_gates_cleared: gateReset.cleared ?? [] }
  })
}

module.exports = scenarioRoutes
