'use strict'

const fastify = require('fastify')
const cors = require('@fastify/cors')
const sensible = require('@fastify/sensible')
const config = require('./config')
const fs = require('fs')

const healthRoutes        = require('./routes/health')
const commandCenterRoutes = require('./routes/commandCenter')
const iotRoutes            = require('./routes/iot')
const fleetRoutes          = require('./routes/fleet')
const trafficRoutes        = require('./routes/traffic')
const scenarioRoutes       = require('./routes/scenarios')
const transitRoutes        = require('./routes/transit')
const { startTransitSimulation } = require('./transit')
const FailureOrchestrator = require('./orchestrator')

async function build () {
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

  // Load Industry Config for Failures
  let industryConfig = {};
  const configPath = process.env.INDUSTRY_CONFIG_PATH;
  if (configPath && fs.existsSync(configPath)) {
    try {
      industryConfig = JSON.parse(fs.readFileSync(configPath, 'utf8'));
      if (industryConfig.industry) industryConfig = industryConfig.industry;
    } catch (e) {
      app.log.error(`Failed to parse industry config: ${e.message}`);
    }
  }

  const orchestrator = new FailureOrchestrator(config, industryConfig);

  // Reconcile loop (15s)
  setInterval(() => {
    orchestrator.reconcile().catch(err => app.log.error(`Reconcile error: ${err.message}`));
  }, 15000);

  // Failure Control Routes
  app.get('/api/v1/failures', async (request, reply) => {
    return Array.from(orchestrator.activeFailures.entries()).map(([id, data]) => ({
      id,
      startTime: new Date(data.startTime).toISOString(),
      params: data.params
    }));
  });

  app.post('/api/v1/failures/:id/start', async (request, reply) => {
    const { id } = request.params;
    const params = request.body || {};
    try {
      await orchestrator.startFailure(id, params);
      return { status: 'started' };
    } catch (e) {
      throw new Error(e.message);
    }
  });

  app.delete('/api/v1/failures/:id/stop', async (request, reply) => {
    const { id } = request.params;
    await orchestrator.stopFailure(id);
    return { status: 'stopped' };
  });

  // Existing Routes
  await app.register(healthRoutes)
  await app.register(commandCenterRoutes)
  await app.register(iotRoutes)
  await app.register(fleetRoutes)
  await app.register(trafficRoutes)
  await app.register(scenarioRoutes)
  await app.register(transitRoutes)

  startTransitSimulation()

  app.addHook('onRequest', async (request) => {
    request.log.info({ method: request.method, url: request.url }, 'incoming request')
  })

  return app;
}

async function start () {
  let app
  try {
    app = await build()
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

start()
