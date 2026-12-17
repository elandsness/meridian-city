'use strict'

/**
 * Meridian Demo Control API
 *
 * Fastify HTTP server exposing the demo orchestration REST API.
 * Consumed by the ops-dashboard demo control panel.
 *
 * Route groups:
 *   GET  /health                         — liveness
 *   GET  /api/v1/status                  — full system state snapshot
 *   GET  /api/v1/command-center          — cross-service health aggregator
 *   GET/POST/DELETE /api/v1/failures/*   — config-driven failure injection (industry.failures.catalog)
 *   GET/POST/DELETE /api/v1/scenarios/*  — DEPRECATED legacy shim over /failures (until the UI moves)
 *   GET/POST/DELETE /api/v1/iot/*        — IoT device/fault-gate CRUD (raw iot-simulator passthrough)
 *   GET/POST /api/v1/fleet/*             — generic fleet status/resize (Demo Control's Fleet panel)
 *   GET/POST /api/v1/traffic/*           — traffic bot control
 */

const fastify = require('fastify')
const cors = require('@fastify/cors')
const sensible = require('@fastify/sensible')
const config = require('./config')

const healthRoutes        = require('./routes/health')
const commandCenterRoutes = require('./routes/commandCenter')
const iotRoutes           = require('./routes/iot')
const fleetRoutes         = require('./routes/fleet')
const trafficRoutes       = require('./routes/traffic')
const failureRoutes       = require('./routes/failures')
const scenarioRoutes      = require('./routes/scenarios')
const adminRoutes         = require('./routes/admin')
const industriesRoutes    = require('./routes/industries')
const jwtPlugin           = require('@fastify/jwt')
const { createFailureSystem } = require('./failures')
const { createPgAdminStore } = require('./admin/store')
const { createPgIndustriesStore } = require('./industries/store')
const { createPurgeQueue, createPgPurgeBackend, createSeedQueue, createPgSeedBackend } = require('./industries/purge-queue')
const { createProvisioningLauncher } = require('./provisioning/jobs')

async function build ({ failures, adminStore, industriesStore, provisioningLauncher, purgeQueue, seedQueue } = {}) {
  const app = fastify({
    logger: {
      level: process.env.LOG_LEVEL || 'info',
    },
    // FR-8.2: cap the upload body at 2 MiB. Fastify's implicit default (1 MiB)
    // is not the documented limit and silently rejects larger overlays with a
    // bare 413; setting it explicitly makes the cap intentional and matches the
    // gateway's bodyLimit so a 2 MiB industry config survives the proxy hop.
    bodyLimit: 2 * 1024 * 1024,
  })

  await app.register(cors, {
    origin: '*',
    methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
    allowedHeaders: '*',
  })

  await app.register(sensible)

  // FR-9.7: demo-control-api verifies admin JWTs itself — same per-install
  // signing secret the gateway signs with (mounted from the deploy.sh Secret).
  // Without it the admin password route answers 503; internal endpoints stay
  // reachable in-cluster.
  if (config.JWT_SECRET) {
    await app.register(jwtPlugin, { secret: config.JWT_SECRET })
  }

  // Upload bodies arrive as raw YAML (text/yaml & friends) or a JSON
  // envelope; fastify's default parsers reject text/* bodies, so register
  // string parsing for the YAML content types.
  app.addContentTypeParser(['text/yaml', 'text/plain', 'application/x-yaml', 'application/yaml'], { parseAs: 'string' }, (req, body, done) => done(null, body))

  // Root hooks must be added before the route plugins are registered, or
  // Fastify's encapsulation leaves those routes without them.
  app.addHook('onRequest', async (request) => {
    request.log.info({ method: request.method, url: request.url }, 'incoming request')
  })

  // One process-wide failure system, shared by every route plugin. The
  // industries store (when present) lets the failure routes resolve each
  // request's catalog by X-Meridian-Industry (see failures/resolver.js).
  const system = failures ?? createFailureSystem({ logger: app.log, industries: industriesStore })
  app.decorate('failures', system)
  // FR-1.11 lifecycle (user ruling 2026-12-17): when a removal begins (or
  // completes immediately), clear that industry's active failures -- entries
  // must not outlive their industry, and reconcile only renews ACTIVE entries,
  // so removed industries also stop renewing their fault-agent leases.
  if (industriesStore) {
    industriesStore.onIndustryRemoving = (id) => system.orchestrator.resetAll({ industryId: id })
  }

  if (adminStore) {
    app.decorate('adminStore', adminStore)
  }

  if (industriesStore) {
    app.decorate('industriesStore', industriesStore)
  }

  // FR-2.4: provisioning Job launcher (in-cluster only; disabled locally).
  if (provisioningLauncher) {
    app.decorate('provisioningLauncher', provisioningLauncher)
  }

  // FR-5.6 (R3): the purge retry queue. Tests inject their own (memory
  // backend); start() wires the durable PG-backed one and runs the sweep.
  const pq = purgeQueue || createPurgeQueue({ logger: app.log })
  app.decorate('purgeQueue', pq)
  // FR-5.6 (OPTION A): the upload-seed retry queue -- same durability, no
  // grace window (seeding is additive + idempotent per target service).
  const sq = seedQueue || createSeedQueue({ logger: app.log })
  app.decorate('seedQueue', sq)
  app.log.info({ failures: system.catalog.list().map((f) => ({ id: f.id, available: f.available })) }, 'failure catalog loaded')

  await app.register(healthRoutes)
  await app.register(commandCenterRoutes)
  await app.register(iotRoutes)
  await app.register(fleetRoutes)
  await app.register(trafficRoutes)
  await app.register(failureRoutes)
  await app.register(scenarioRoutes)
  if (adminStore) {
    await app.register(adminRoutes)
  }
  if (industriesStore) {
    await app.register(industriesRoutes)
  }

  app.addHook('onClose', async () => {
    system.orchestrator.shutdown()
    if (provisioningLauncher) provisioningLauncher.stop()
    pq.stop()
    sq.stop()
  })

  return app
}

async function start () {
  let app
  try {
    const adminStore = createPgAdminStore({ logger: console, initialPassword: config.ADMIN_INITIAL_PASSWORD })
    const industriesStore = createPgIndustriesStore({ logger: console, maxIndustries: config.MAX_INDUSTRIES })
    const provisioningLauncher = createProvisioningLauncher({ config, store: industriesStore, logger: console })
    // FR-5.6: durable purge queue -- survives restarts, sweeps until confirmed.
    const purgeQueue = createPurgeQueue({ backend: createPgPurgeBackend(), logger: console })
    // FR-5.6 OPTION A: durable seed queue -- upload-seeding retried until
    // every data-owning service confirms its baseline rows.
    const seedQueue = createSeedQueue({ backend: createPgSeedBackend(), logger: console })
    app = await build({ adminStore, industriesStore, provisioningLauncher, purgeQueue, seedQueue })
    app.failures.orchestrator.startReconcileLoop()
    purgeQueue.start()
    seedQueue.start()
    await app.listen({ port: config.PORT, host: '0.0.0.0' })
    app.log.info(`Demo Control API running on port ${config.PORT}`)
  } catch (err) {
    if (app) {
      app.log.error(err)
    } else {
      console.error(err)
    }
    process.exit(1)
  }
}

if (require.main === module) start()

module.exports = { build }
