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
const transitRoutes       = require('./routes/transit')
const { startTransitSimulation } = require('./transit')
const { createFailureSystem } = require('./failures')

async function build ({ failures } = {}) {
  const app = fastify({
    logger: {
      level: process.env.LOG_LEVEL || 'info',
    },
  })

  await app.register(cors, {
    origin: '*',
    methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
    allowedHeaders: '*',
  })

  await app.register(sensible)

  // Root hooks must be added before the route plugins are registered, or
  // Fastify's encapsulation leaves those routes without them.
  app.addHook('onRequest', async (request) => {
    request.log.info({ method: request.method, url: request.url }, 'incoming request')
  })

  // One process-wide failure system, shared by every route plugin.
  const system = failures ?? createFailureSystem({ logger: app.log })
  app.decorate('failures', system)
  app.log.info({ failures: system.catalog.list().map((f) => ({ id: f.id, available: f.available })) }, 'failure catalog loaded')

  await app.register(healthRoutes)
  await app.register(commandCenterRoutes)
  await app.register(iotRoutes)
  await app.register(fleetRoutes)
  await app.register(trafficRoutes)
  await app.register(failureRoutes)
  await app.register(scenarioRoutes)
  await app.register(transitRoutes)

  app.addHook('onClose', async () => system.orchestrator.shutdown())

  return app
}

async function start () {
  let app
  try {
    app = await build()
    // In-memory transit simulation (vehicles + statuses for the public map).
    startTransitSimulation()
    app.failures.orchestrator.startReconcileLoop()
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
