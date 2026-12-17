'use strict'

/**
 * IoT device fleet routes — thin proxy onto the iot-simulator's admin API
 * (services/iot-simulator/internal/admin/server.go), for a future UI to wire
 * up device CRUD and ongoing fault-gate problem injection.
 *
 * GET    /api/v1/iot/device-types         — configured device types/hierarchy/metrics
 * GET    /api/v1/iot/devices              — list devices (optional ?type=)
 * POST   /api/v1/iot/devices              — add device(s): { type, count, parent_id }
 * DELETE /api/v1/iot/devices/:id          — remove a device (cascades to children)
 * GET    /api/v1/iot/fault-gates          — list active fault gates by device type
 * PUT    /api/v1/iot/fault-gates/:type    — set an ongoing fault gate
 * DELETE /api/v1/iot/fault-gates/:type    — disable/clear a fault gate
 */

const config = require('../config')
const proxy = require('../proxy')

/**
 * Phase 3 (FR-3.2): forward the caller's industry so iot-simulator can scope
 * fleet operations per industry. The gateway resolves/validates the header on
 * every non-exempt /api/v1 path (missing => default industry, unknown => 400
 * at the edge); absent here means a direct in-cluster call, which the
 * simulator resolves to its own default industry.
 *
 * @param {import('fastify').FastifyRequest} request
 * @returns {object|undefined} headers object for the proxy helpers
 */
function industryHeaders (request) {
  const id = request.headers['x-meridian-industry']
  return typeof id === 'string' && id ? { 'x-meridian-industry': id } : undefined
}

/**
 * @param {import('fastify').FastifyInstance} fastify
 */
async function iotRoutes (fastify) {
  fastify.get('/api/v1/iot/device-types', async (request, reply) => {
    const result = await proxy.get(`${config.IOT_SIMULATOR_URL}/api/v1/iot/device-types`, undefined, industryHeaders(request))
    return reply.status(result.ok ? 200 : 502).send(result.data)
  })

  fastify.get('/api/v1/iot/devices', async (request, reply) => {
    const qs = request.query?.type ? `?type=${encodeURIComponent(request.query.type)}` : ''
    const result = await proxy.get(`${config.IOT_SIMULATOR_URL}/api/v1/iot/devices${qs}`, undefined, industryHeaders(request))
    return reply.status(result.ok ? 200 : 502).send(result.data)
  })

  fastify.post('/api/v1/iot/devices', async (request, reply) => {
    const { type, count, parent_id: parentId } = request.body || {}
    if (!type) {
      return reply.status(400).send({ error: 'type is required' })
    }
    const result = await proxy.post(`${config.IOT_SIMULATOR_URL}/api/v1/iot/devices`, {
      type, count: count || 1, parent_id: parentId || '',
    }, undefined, industryHeaders(request))
    return reply.status(result.ok ? 201 : 502).send(result.data)
  })

  fastify.delete('/api/v1/iot/devices/:id', async (request, reply) => {
    const result = await proxy.del(`${config.IOT_SIMULATOR_URL}/api/v1/iot/devices/${encodeURIComponent(request.params.id)}`, undefined, industryHeaders(request))
    return reply.status(result.ok ? 200 : 404).send({ ok: result.ok })
  })

  fastify.get('/api/v1/iot/fault-gates', async (request, reply) => {
    const result = await proxy.get(`${config.IOT_SIMULATOR_URL}/api/v1/iot/fault-gates`, undefined, industryHeaders(request))
    return reply.status(result.ok ? 200 : 502).send(result.data)
  })

  fastify.put('/api/v1/iot/fault-gates/:type', async (request, reply) => {
    const result = await proxy.put(
      `${config.IOT_SIMULATOR_URL}/api/v1/iot/fault-gates/${encodeURIComponent(request.params.type)}`,
      request.body || {},
      undefined,
      industryHeaders(request)
    )
    return reply.status(result.ok ? 200 : 502).send(result.data)
  })

  fastify.delete('/api/v1/iot/fault-gates/:type', async (request, reply) => {
    const result = await proxy.del(`${config.IOT_SIMULATOR_URL}/api/v1/iot/fault-gates/${encodeURIComponent(request.params.type)}`, undefined, industryHeaders(request))
    return reply.status(result.ok ? 200 : 404).send({ ok: result.ok })
  })
}

module.exports = iotRoutes
