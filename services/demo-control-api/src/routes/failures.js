'use strict'

/**
 * Config-driven failure injection (replaces /api/v1/scenarios/*).
 * Reached through the gateway as /api/v1/demo-control/failures/...
 *
 * The failure catalog is per industry: which catalog answers a request is
 * decided by X-Meridian-Industry (the gateway validates it on every
 * /api/v1/* call -- unknown id 400s at the edge; missing resolves to the
 * default). The orchestrator's active tracking is keyed by (industry, id),
 * so each industry's view lists/stops its own actives. Conflict detection is
 * industry-scoped too (user ruling 2026-12-17): another industry's actives
 * never 409 this start -- removed industries stop 409ing everyone. Fault
 * application itself stays global -- the fault contract has no industry
 * dimension.
 *
 * GET    /api/v1/failures                 catalog (+ availability, resolved select options)
 * GET    /api/v1/failures/active          active failures with step progress + per-target status
 * POST   /api/v1/failures/:id/start       body {params, clear_mode, clear_minutes}
 *                                          201 | 404 unknown | 409 conflict | 422 invalid/unavailable | 502 unreachable
 * DELETE /api/v1/failures/active/:id      stop one failure
 * POST   /api/v1/failures/reset-all       stop this industry's failures + reconcile touched targets
 *                                          (+ the iot-simulator's legacy fault gates)
 * GET    /api/v1/failures/targets         debug: each target agent's own GET /admin/faults
 */

const { FailureError } = require('../failures/errors')
const { clearAllFaultGates } = require('../iotOps')
const { industryHeaders } = require('../industry-headers')

function sendError (reply, err) {
  if (err instanceof FailureError) {
    return reply.status(err.statusCode).send({ error: err.message, ...err.details })
  }
  reply.log.error(err)
  return reply.status(500).send({ error: err.message })
}

/**
 * @param {import('fastify').FastifyInstance} fastify
 */
async function failureRoutes (fastify) {
  const { resolver, orchestrator } = fastify.failures
  // Per-request industry resolution: header -> that industry's catalog;
  // missing/unknown -> the default industry's (defensive for direct callers).
  const ctxOf = (request) => resolver.resolve(request.headers['x-meridian-industry'])

  fastify.get('/api/v1/failures', async (request) => {
    const { catalog } = await ctxOf(request)
    return { items: catalog.list() }
  })

  fastify.get('/api/v1/failures/active', async (request) => {
    const ctx = await ctxOf(request)
    return { items: orchestrator.listActive(ctx) }
  })

  fastify.get('/api/v1/failures/targets', async () => ({ items: await orchestrator.inspectTargets() }))

  fastify.post('/api/v1/failures/:id/start', async (request, reply) => {
    try {
      const ctx = await ctxOf(request)
      const active = await orchestrator.start(request.params.id, request.body || {}, ctx)
      return reply.status(201).send(active)
    } catch (err) {
      return sendError(reply, err)
    }
  })

  fastify.delete('/api/v1/failures/active/:id', async (request, reply) => {
    try {
      const ctx = await ctxOf(request)
      return reply.send(await orchestrator.stop(request.params.id, ctx))
    } catch (err) {
      return sendError(reply, err)
    }
  })

  fastify.post('/api/v1/failures/reset-all', async (request) => {
    const ctx = await ctxOf(request)
    const result = await orchestrator.resetAll(ctx)
    // Until iot-simulator speaks /admin/faults (iot_anomaly), its legacy
    // per-device-type fault gates are the IoT fault path -- clear those too.
    const gates = await clearAllFaultGates(industryHeaders(request)).catch(() => ({ cleared: [] }))
    return { ...result, iot_fault_gates_cleared: gates.cleared ?? [] }
  })
}

module.exports = failureRoutes
module.exports.sendError = sendError
