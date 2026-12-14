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

// FR-2.8: the Helm bootstrap hook's self-signed upload token (see requireAdmin).
const BOOTSTRAP_PURPOSE = 'helm-bootstrap'
const BOOTSTRAP_MAX_TTL_S = 600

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

  /**
   * FR-9.5 + FR-9.7: admin role AND current session version, verified here.
   * Returns the JWT payload or null (already answered).
   *
   * The session-version check is what makes a password change or reset sign
   * out every other admin session (AC-13): a token whose `sv` no longer matches
   * demo_config.admin is refused, exactly as on the password route.
   *
   * `opts.allowBootstrap` (upload only): the Helm install/upgrade hook Job
   * (FR-2.8) self-signs a token with the per-install signing secret but cannot
   * know the session version, which lives in the database. It is accepted only
   * when it carries purpose=helm-bootstrap, a short lifetime and this exact
   * route — never on remove/default/source, and a revoked user session can
   * never present one (minting it needs the signing secret).
   */
  async function requireAdmin (request, reply, opts = {}) {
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
    if (payload.purpose === BOOTSTRAP_PURPOSE) {
      const lifetime = (payload.exp || 0) - (payload.iat || 0)
      if (opts.allowBootstrap && payload.iat && payload.exp && lifetime > 0 && lifetime <= BOOTSTRAP_MAX_TTL_S) {
        return payload
      }
      sendError(reply, 403, 'Bootstrap token not accepted on this route')
      return null
    }
    const adminStore = fastify.adminStore
    if (!adminStore) {
      sendError(reply, 503, 'Admin store not configured')
      return null
    }
    let current
    try {
      current = await adminStore.getSessionVersion()
    } catch (err) {
      sendError(reply, 503, 'Admin store unavailable — database not ready')
      return null
    }
    if (current === null || payload.sv === undefined || payload.sv !== current) {
      request.log.warn({ event: 'admin_auth', result: 'session_revoked' }, 'admin session revoked')
      sendError(reply, 401, 'Admin session revoked — sign in again')
      return null
    }
    return payload
  }

  // FR-1.1/FR-1.5: upload or replace. Validation failure => 400 with field
  // paths; nothing is stored (AC-2). On success, FR-2.4 provisioning runs as
  // a Kubernetes Job (fire-and-forget: the upload itself never fails because
  // of the cluster — FR-2.5 keeps the outcome on the record for retry).
  fastify.post('/api/v1/industries', async (request, reply) => {
    const payload = await requireAdmin(request, reply, { allowBootstrap: true })
    if (!payload) return
    try {
      const summary = await store.upload({ sourceYaml: extractYaml(request), uploadedBy: payload.sub || null })
      if (fastify.provisioningLauncher) {
        fastify.provisioningLauncher.triggerProvision(summary.industry_id)
      }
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
  // FR-1.11 also removes the industry's Dynatrace objects: the delete Job is
  // fired only after the row is gone, and carries the RUM frontend id read
  // BEFORE removal (frontends cannot be listed — the collection GET is 405 —
  // so the record is the only place their ids live).
  fastify.delete('/api/v1/industries/:id', async (request, reply) => {
    const payload = await requireAdmin(request, reply)
    if (!payload) return
    try {
      let rumFrontendId = null
      try {
        const rec = await store.get(request.params.id)
        rumFrontendId = rec.rum_frontend_id || null
      } catch (err) {
        // Not found / unavailable — the authoritative check happens in remove().
      }
      const result = await store.remove(request.params.id)
      if (fastify.provisioningLauncher) {
        fastify.provisioningLauncher.triggerDelete(request.params.id, rumFrontendId)
      }
      return reply.code(200).send(result)
    } catch (err) {
      return mapStoreError(reply, err)
    }
  })

  // FR-2.5: retry a failed provision (admin). The provisioner is idempotent,
  // so re-running for the same config_version replaces the failed Job.
  fastify.post('/api/v1/industries/:id/provision', async (request, reply) => {
    const payload = await requireAdmin(request, reply)
    if (!payload) return
    try {
      await store.get(request.params.id) // 404 for unknown/removed ids
    } catch (err) {
      return mapStoreError(reply, err)
    }
    const started = fastify.provisioningLauncher
      ? await fastify.provisioningLauncher.triggerProvision(request.params.id)
      : false
    return reply.code(202).send({ industry_id: request.params.id, provisioning: !!started })
  })

  // Review issue 1: RUM frontends cannot be listed on the tenant side (the
  // platform collection GET is 405 — spike 002 Q2), so demo-control's records
  // are the only durable source of frontend ids. This internal endpoint lets
  // the pre-delete deprovision hook collect them before `helm uninstall` takes
  // the database away. In-cluster callers only (the NetworkPolicy admits
  // own-namespace pods); never gateway-proxied — /internal/* is not in the
  // gateway route table.
  fastify.get('/internal/industries', async (request, reply) => {
    try {
      const listed = await store.list()
      const items = (listed.items || [])
        .filter((r) => r.rum_frontend_id)
        .map((r) => ({ industry_id: r.industry_id, rum_frontend_id: r.rum_frontend_id }))
      return reply.code(200).send({ items })
    } catch (err) {
      return mapStoreError(reply, err)
    }
  })

  // FR-2.5: the provisioning Job reports its own outcome here (in-cluster
  // caller; never gateway-proxied — /internal/* is not in the gateway route
  // table). Best-effort from the Job's side: demo-control-api also polls the
  // Job and records the terminal state itself if no report ever arrives.
  fastify.post('/internal/industries/:id/provisioning-result', async (request, reply) => {
    const body = request.body && typeof request.body === 'object' && !Buffer.isBuffer(request.body) ? request.body : {}
    const status = typeof body.status === 'string' ? body.status.trim() : ''
    if (!status) return sendError(reply, 400, 'status is required')
    const fields = { status }
    if (typeof body.log_tail === 'string') fields.provisioning_log = body.log_tail.slice(-8000)
    if (typeof body.rum_frontend_id === 'string' && body.rum_frontend_id.trim()) {
      fields.rum_frontend_id = body.rum_frontend_id.trim()
    }
    try {
      await store.setProvisioningStatus(request.params.id, fields)
      return reply.code(200).send({ ok: true })
    } catch (err) {
      return mapStoreError(reply, err)
    }
  })
}

module.exports = industriesRoutes
module.exports.default = industriesRoutes
