'use strict'

/**
 * Config-driven failure injection (replaces /api/v1/scenarios/*).
 * Reached through the gateway as /api/v1/demo-control/failures/...
 *
 * GET    /api/v1/failures                 catalog (+ availability, resolved select options)
 * GET    /api/v1/failures/active          active failures with step progress + per-target status
 * POST   /api/v1/failures/:id/start       body {params, clear_mode, clear_minutes}
 *                                          201 | 404 unknown | 409 conflict | 422 invalid/unavailable | 502 unreachable
 * DELETE /api/v1/failures/active/:id      stop one failure
 * POST   /api/v1/failures/reset-all       stop all + DELETE /admin/faults on every known target
 *                                          (+ the iot-simulator's legacy fault gates)
 * GET    /api/v1/failures/targets         debug: each target agent's own GET /admin/faults
 */

const { FailureError } = require('../failures/errors')
const { clearAllFaultGates } = require('../iotOps')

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
  const { catalog, orchestrator } = fastify.failures

  fastify.get('/api/v1/failures', async () => ({ items: catalog.list() }))

  fastify.get('/api/v1/failures/active', async () => ({ items: orchestrator.listActive() }))

  fastify.get('/api/v1/failures/targets', async () => ({ items: await orchestrator.inspectTargets() }))

  fastify.post('/api/v1/failures/:id/start', async (request, reply) => {
    try {
      const active = await orchestrator.start(request.params.id, request.body || {})
      return reply.status(201).send(active)
    } catch (err) {
      return sendError(reply, err)
    }
  })

  fastify.delete('/api/v1/failures/active/:id', async (request, reply) => {
    try {
      return reply.send(await orchestrator.stop(request.params.id))
    } catch (err) {
      return sendError(reply, err)
    }
  })

  fastify.post('/api/v1/failures/reset-all', async () => {
    const result = await orchestrator.resetAll()
    // Until iot-simulator speaks /admin/faults (iot_anomaly), its legacy
    // per-device-type fault gates are the IoT fault path -- clear those too.
    const gates = await clearAllFaultGates().catch(() => ({ cleared: [] }))
    return { ...result, iot_fault_gates_cleared: gates.cleared ?? [] }
  })
}

module.exports = failureRoutes
module.exports.sendError = sendError
