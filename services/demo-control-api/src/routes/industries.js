'use strict'

/**
 * Demo Config Manager API (FR-1): upload / list / get / source / default /
 * remove for industry configs. Browser paths go through the gateway's
 * /api/v1/demo-control/ prefix; on this service they are /api/v1/industries*.
 *
 * Trust model (FR-9.5/AC-9): demo-control-api verifies the admin JWT itself —
 * signature and role — and never relies on the gateway having checked. The
 * gateway additionally role-gates /api/v1/demo-control/industries (defense in
 * depth); both layers answer 403 to non-admins.
 *
 * Bodies: raw YAML (text/yaml & friends) or a JSON envelope { yaml } — the
 * frontend sends whichever is natural for the file picker / drag-and-drop.
 */

const { errors: storeErrors } = require('../industries/store')

function sendError (reply, code, message, extra) {
  return reply.code(code).send(Object.assign({ error: message, message }, extra || {}))
}

function mapStoreError (reply, err) {
  if (err instanceof storeErrors.IndustryValidationError) {
    return sendError(reply, 400, err.message, { errors: err.errors })
  }
  if (err instanceof storeErrors.IndustryConflictError) return sendError(reply, 409, err.message)
  if (err instanceof storeErrors.IndustryNotFoundError) return sendError(reply, 404, err.message)
  if (err instanceof storeErrors.IndustryUnavailableError) return sendError(reply, 503, err.message)
  throw err
}

function extractYaml (request) {
  const body = request.body
  if (typeof body === 'string') return body
  if (body && typeof body === 'object' && !Buffer.isBuffer(body)) {
    const v = body.yaml ?? body.source_yaml ?? body.source
    if (typeof v === 'string') return v
  }
  return null
}

async function industriesRoutes (fastify) {
  const store = fastify.industriesStore

  /** FR-9.5: admin role, verified here. Returns the JWT payload or null (already answered). */
  async function requireAdmin (request, reply) {
    if (!fastify.jwt) {
      sendError(reply, 503, 'Admin JWT verification not configured (JWT_SECRET missing)')
      return null
    }
    let payload
    try {
      payload = await request.jwtVerify()
    } catch (err) {
      sendError(reply, 401, 'Unauthorized')
      return null
    }
    if (!payload || payload.role !== 'admin') {
      sendError(reply, 403, 'Admin role required')
      return null
    }
    return payload
  }

  // FR-1.1/FR-1.5: upload or replace. Validation failure => 400 with field
  // paths; nothing is stored (AC-2).
  fastify.post('/api/v1/industries', async (request, reply) => {
    const payload = await requireAdmin(request, reply)
    if (!payload) return
    try {
      const summary = await store.upload({ sourceYaml: extractYaml(request), uploadedBy: payload.sub || null })
      return reply.code(summary.replaced ? 200 : 201).send(summary)
    } catch (err) {
      return mapStoreError(reply, err)
    }
  })

  // FR-1.7: the list is the picker.
  fastify.get('/api/v1/industries', async (request, reply) => {
    const payload = await requireAdmin(request, reply)
    if (!payload) return
    try {
      return reply.code(200).send(await store.list())
    } catch (err) {
      return mapStoreError(reply, err)
    }
  })

  fastify.get('/api/v1/industries/:id', async (request, reply) => {
    const payload = await requireAdmin(request, reply)
    if (!payload) return
    try {
      return reply.code(200).send(await store.get(request.params.id))
    } catch (err) {
      return mapStoreError(reply, err)
    }
  })

  // FR-1.10: download action.
  fastify.get('/api/v1/industries/:id/source', async (request, reply) => {
    const payload = await requireAdmin(request, reply)
    if (!payload) return
    try {
      const source = await store.getSource(request.params.id)
      return reply
        .header('content-type', 'text/yaml; charset=utf-8')
        .header('content-disposition', `attachment; filename="values-${request.params.id}.yaml"`)
        .send(source)
    } catch (err) {
      return mapStoreError(reply, err)
    }
  })

  // FR-1.9: make a loaded config the default.
  fastify.post('/api/v1/industries/:id/default', async (request, reply) => {
    const payload = await requireAdmin(request, reply)
    if (!payload) return
    try {
      return reply.code(200).send(await store.setDefault(request.params.id))
    } catch (err) {
      return mapStoreError(reply, err)
    }
  })

  // FR-1.11/FR-1.12: removal; the default config cannot be removed (409).
  fastify.delete('/api/v1/industries/:id', async (request, reply) => {
    const payload = await requireAdmin(request, reply)
    if (!payload) return
    try {
      return reply.code(200).send(await store.remove(request.params.id))
    } catch (err) {
      return mapStoreError(reply, err)
    }
  })
}

module.exports = industriesRoutes
module.exports.default = industriesRoutes
