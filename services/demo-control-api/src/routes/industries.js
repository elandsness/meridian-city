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

const { errors: storeErrors, STATUS, isRemovalState } = require('../industries/store')
const config = require('../config')

/** FR-6.3: total declared generator budget (sum of per-type maxActive). */
function declaredMaxActiveTotal (record) {
  const cfg = record && record.config
  const entities = cfg && cfg.entities
  if (!entities || typeof entities !== 'object') return 0
  return Object.values(entities).reduce((sum, def) => {
    const maxActive = def && def.generator && def.generator.maxActive
    return sum + (Number(maxActive) || 0)
  }, 0)
}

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
      // FR-5.6: a re-upload reclaims the row (e.g. after removal_failed) --
      // drop any stale pending purge so it cannot wipe the new config's rows.
      await fastify.purgeQueue.clear(summary.industry_id)
      // FR-5.6 OPTION A: upload-seeding -- each data-owning service creates
      // its baseline rows for this industry (idempotent; re-seeding never
      // duplicates). The durable seed queue retries until every target
      // confirms, surviving demo-control restarts.
      await fastify.seedQueue.enqueue(summary.industry_id)
      if (fastify.provisioningLauncher) {
        fastify.provisioningLauncher.triggerProvision(summary.industry_id)
      }
      const body = { ...summary }
      // FR-6.3: warn at upload when the declared per-type generator budgets
      // across all loaded configs would exceed the instance-wide cap.
      const cap = config.DEMO_CONFIG_MAX_ACTIVE_ENTITIES
      if (cap > 0) {
        // store.list() returns summaries without the config; the feed carries
        // each row's full config. Industries being removed don't count.
        const loaded = (await store.feed()).industries.filter((r) => !isRemovalState(r.status))
        const declared = loaded.reduce((sum, r) => sum + declaredMaxActiveTotal(r), 0)
        if (declared > cap) {
          body.warning = `Declared generator budgets total ${declared} maxActive entities across ${loaded.length} loaded config(s) -- above the instance-wide cap of ${cap} (demoConfig.maxActiveEntities). Generation pauses at the cap.`
        }
      }
      return reply.code(summary.replaced ? 200 : 201).send(body)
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
  // With Dynatrace provisioning running, removal is two-phase: the row is
  // marked `removing` (generators stop on that config_version bump) and the
  // deprovision Job deletes the Dynatrace objects; the row goes only when the
  // Job succeeds, and a failure leaves it `removal_failed` with the log and a
  // Retry. The row also keeps the RUM frontend id, the only place it lives
  // (frontends cannot be listed). Without a launcher there is nothing in
  // Dynatrace to clean up, so the row is deleted at once.
  fastify.delete('/api/v1/industries/:id', async (request, reply) => {
    const payload = await requireAdmin(request, reply)
    if (!payload) return
    const id = request.params.id
    const launcher = fastify.provisioningLauncher
    try {
      if (!launcher || !launcher.enabled) {
        const removed = await store.remove(id)
        // FR-5.6: enqueue the purge -- the queue retries until every schema
        // service confirms; the grace window orders it after generation stops.
        await fastify.purgeQueue.enqueue(id)
        return reply.code(200).send(removed)
      }
      const result = await store.beginRemoval(id)
      // FR-5.6: enqueue at removal start; the grace period (PURGE_GRACE_MS)
      // guarantees the first purge attempt lands after the feed has stopped
      // generation for this industry -- no orphan rows.
      await fastify.purgeQueue.enqueue(id)
      await launcher.triggerDelete(id, result.rum_frontend_id)
      return reply.code(202).send(result)
    } catch (err) {
      return mapStoreError(reply, err)
    }
  })

  // R3 (FR-5.6): purge-queue visibility -- the retry-until-confirmed queue is
  // admin-visible, not just log-visible. Pending entries mean a schema service
  // has not confirmed the purge yet; the queue keeps retrying with backoff.
  fastify.get('/api/v1/admin/purge-queue', async (request, reply) => {
    const payload = await requireAdmin(request, reply)
    if (!payload) return
    try {
      const items = await fastify.purgeQueue.list()
      return reply.code(200).send({ items })
    } catch (err) {
      request.log.error({ event: 'purge_queue', err: err.message }, 'purge queue list failed')
      return sendError(reply, 503, 'Purge queue unavailable — database not ready')
    }
  })

  // FR-5.6 OPTION A: seed-queue visibility -- pending entries mean a schema
  // service has not confirmed its baseline seeding yet; the queue keeps
  // retrying with backoff until it does.
  fastify.get('/api/v1/admin/seed-queue', async (request, reply) => {
    const payload = await requireAdmin(request, reply)
    if (!payload) return
    try {
      const items = await fastify.seedQueue.list()
      return reply.code(200).send({ items })
    } catch (err) {
      request.log.error({ event: 'seed_queue', err: err.message }, 'seed queue list failed')
      return sendError(reply, 503, 'Seed queue unavailable — database not ready')
    }
  })

  // FR-2.5: retry a failed provision (admin). The provisioner is idempotent,
  // so re-running for the same config_version replaces the failed Job.
  // A row in `removal_failed` is retried as a removal, not a provision.
  fastify.post('/api/v1/industries/:id/provision', async (request, reply) => {
    const payload = await requireAdmin(request, reply)
    if (!payload) return
    const id = request.params.id
    const launcher = fastify.provisioningLauncher
    let record
    try {
      record = await store.get(id) // 404 for unknown/removed ids
      if (record.status === STATUS.REMOVING) {
        return sendError(reply, 409, `"${id}" is being removed`)
      }
      if (record.status === STATUS.REMOVAL_FAILED) {
        if (!launcher || !launcher.enabled) {
          const removed = await store.remove(id)
          await fastify.purgeQueue.enqueue(id)
          return reply.code(200).send(removed)
        }
        const result = await store.beginRemoval(id)
        await fastify.purgeQueue.enqueue(id)
        const started = await launcher.triggerDelete(id, result.rum_frontend_id)
        return reply.code(202).send({ industry_id: id, removing: !!started })
      }
    } catch (err) {
      return mapStoreError(reply, err)
    }
    const started = launcher ? await launcher.triggerProvision(id) : false
    return reply.code(202).send({ industry_id: id, provisioning: !!started })
  })

  // Review issue 1: RUM frontends cannot be listed on the tenant side (the
  // platform collection GET is 405 — spike 002 Q2), so demo-control's records
  // are the only durable source of frontend ids. This internal endpoint lets
  // the pre-delete deprovision hook collect them before `helm uninstall` takes
  // the database away. In-cluster callers only (the NetworkPolicy admits
  // own-namespace pods); never gateway-proxied — /internal/* is not in the
  // gateway route table.
  // Named under /internal/provisioning/ so it never collides with the Phase 2
  // config feed for services (FR-4.3: GET /internal/industries?since_version=).
  // Rows being removed are included: their frontends still exist.
  fastify.get('/internal/provisioning/rum-frontends', async (request, reply) => {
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

  // FR-4.3: the runtime config feed — every consumer polls this
  // (GET /internal/industries?since_version=). In-cluster callers only
  // (NetworkPolicy); never gateway-proxied — /internal/* is not in the
  // gateway route table. No credentials: same trust model as the other
  // /internal routes. `since_version` matching the current config_version
  // answers 304 so a 10 s poll is nearly free.
  fastify.get('/internal/industries', async (request, reply) => {
    try {
      const feed = await store.feed()
      const since = request.query.since_version
      if (since !== undefined && String(feed.config_version) === String(since)) {
        return reply.code(304).send()
      }
      return reply.code(200).send(feed)
    } catch (err) {
      return mapStoreError(reply, err)
    }
  })

  // FR-2.4: the provisioning Job fetches the uploaded industry block here when
  // it starts (an env var is capped at 128 KiB; uploads may be up to 2 MiB).
  // 404 for a removed or removing industry, so a late Job fails instead of
  // recreating objects that are being deleted. In-cluster only (NetworkPolicy).
  fastify.get('/internal/provisioning/industries/:id/config', async (request, reply) => {
    try {
      const record = await store.getRecord(request.params.id)
      if (isRemovalState(record.status)) {
        return sendError(reply, 404, `"${request.params.id}" is being removed`)
      }
      return reply.code(200).send(record.config || {})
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
    // FR-7.6: the agentless RUM tag settings for the industry's frontend, as
    // fetched from the platform manual-insertion-tags API at frontend creation.
    // Rides the config feed to the gateway, which surfaces it in the browser
    // config; the SPA loads the agent at runtime (nginx no longer injects).
    if (typeof body.rum_tag === 'string' && body.rum_tag.trim()) {
      fields.rum_tag = body.rum_tag.trim().slice(0, 8192)
    }
    // FR-1.7/FR-1.8: the industry's shared filter segment name, reported by
    // the industry-scope provisioner (meridian(<hash>)-<id>). Shown in the
    // Admin table with a copy button.
    if (typeof body.segment_name === 'string' && body.segment_name.trim()) {
      fields.segment_name = body.segment_name.trim().slice(0, 256)
    }
    try {
      const recorded = await store.setProvisioningStatus(request.params.id, fields)
      if (recorded === false) {
        return sendError(reply, 409, `"${request.params.id}" is being removed — provisioning result ignored`)
      }
      return reply.code(200).send({ ok: true })
    } catch (err) {
      return mapStoreError(reply, err)
    }
  })
}

module.exports = industriesRoutes
module.exports.default = industriesRoutes
