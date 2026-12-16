'use strict'

const fs = require('fs')
const fastify = require('fastify')
const cors = require('@fastify/cors')
const sensible = require('@fastify/sensible')
const authPlugin = require('./plugins/auth')
const healthRoutes = require('./routes/health')
const authRoutes = require('./routes/auth')
const proxyRoutes = require('./routes/proxy')
const publicIndustryRoutes = require('./routes/public-industries')
const { IndustryRegistry, isIndustryExemptPath } = require('./industry-registry')
const { createFaultAgent } = require('./faultAgent')
const { createLoginLimiter } = require('./admin-login-limiter')

// Load Industry Config for Semantic Routing
let industryConfig = {}
const configPath = process.env.INDUSTRY_CONFIG_PATH
if (configPath && fs.existsSync(configPath)) {
  try {
    industryConfig = JSON.parse(fs.readFileSync(configPath, 'utf8'))
  } catch (e) {
    console.error(`Failed to parse industry config at ${configPath}: ${e.message}`)
  }
}

// FR-9.1: the built-in default below is public in this repo — a gateway that
// signs logins with it accepts tokens minted by any other install (and by
// anyone who reads the repo), so the gateway refuses to start when the secret
// is missing or still at the default. scripts/deploy.sh generates a per-install
// 256-bit secret into Secret <release>-signing-secret, and the chart mounts it
// as JWT_SECRET (helm/templates/api-gateway.yaml). Local dev: set JWT_SECRET
// to any non-default value.
const JWT_SECRET_DEFAULT='meridian-demo-secret-change-me'

const config = {
  PORT: process.env.PORT || 3000,
  JWT_SECRET: process.env.JWT_SECRET || JWT_SECRET_DEFAULT,
  AUTH_USERNAME: process.env.AUTH_USERNAME || 'demo',
  AUTH_PASSWORD: process.env.AUTH_PASSWORD || 'dynatrace',
  // FR-9.4: the admin account is not the basic-auth operator above — its
  // bcrypt hash lives in demo-control-api's database (one per install). The
  // login dispatcher forwards this username to demo-control's internal login.
  ADMIN_USERNAME: process.env.ADMIN_USERNAME || 'admin',
  DEMO_API_KEY: process.env.DEMO_API_KEY || '',
  // FR-9.10: trust proxy headers so the admin-login limiter buckets by the
  // real client address (helm sets TRUST_PROXY behind the ingress); without
  // it every request appears to come from the load balancer — one shared
  // bucket anyone could use to lock the admin out.
  TRUST_PROXY: process.env.TRUST_PROXY === 'true' || process.env.TRUST_PROXY === '1',
  ADMIN_LOGIN_MAX_ATTEMPTS: parseInt(process.env.ADMIN_LOGIN_MAX_ATTEMPTS || '5', 10),
  ADMIN_LOGIN_WINDOW_MS: parseInt(process.env.ADMIN_LOGIN_WINDOW_MS || '60000', 10),
  // FR-4.3: how often the gateway polls demo-control's runtime config feed.
  INDUSTRY_FEED_POLL_MS: parseInt(process.env.INDUSTRY_FEED_POLL_MS || '10000', 10),
  CITIZEN_SERVICE_URL: process.env.CITIZEN_SERVICE_URL || 'http://localhost:8081',
  SERVICE_DISPATCH_URL: process.env.SERVICE_DISPATCH_URL || 'http://localhost:8082',
  CITY_OPERATIONS_URL: process.env.CITY_OPERATIONS_URL || 'http://localhost:8083',
  FLIGHT_OPS_URL: process.env.FLIGHT_OPS_URL || 'http://localhost:8092',
  PASSENGER_SERVICE_URL: process.env.PASSENGER_SERVICE_URL || 'http://localhost:8093',
  ANALYTICS_SERVICE_URL: process.env.ANALYTICS_SERVICE_URL || 'http://localhost:8084',
  AI_SERVICE_URL: process.env.AI_SERVICE_URL || 'http://localhost:8085',
  NOTIFICATION_SERVICE_URL: process.env.NOTIFICATION_SERVICE_URL || 'http://localhost:8087',
  COMMERCE_SERVICE_URL: process.env.COMMERCE_SERVICE_URL || 'http://localhost:8090',
  BILLING_SERVICE_URL: process.env.BILLING_SERVICE_URL || 'http://localhost:8091',
  DEMO_CONTROL_API_URL: process.env.DEMO_CONTROL_API_URL || 'http://localhost:3001',
  IDENTITY_SERVICE_URL: process.env.IDENTITY_SERVICE_URL || 'http://localhost:8081',
  WORKFLOW_SERVICE_URL: process.env.WORKFLOW_SERVICE_URL || 'http://localhost:8083',
  TRANSACTION_SERVICE_URL: process.env.TRANSACTION_SERVICE_URL || 'http://localhost:8090',
  JOURNEY_SERVICE_URL: process.env.JOURNEY_SERVICE_URL || 'http://localhost:8093',
  IOT_SIMULATOR_URL: process.env.IOT_SIMULATOR_URL || 'http://localhost:8088',
  NEWS_TICKER_SERVICE_URL: process.env.NEWS_TICKER_SERVICE_URL || 'http://localhost:8095',
  WEATHER_SERVICE_URL: process.env.WEATHER_SERVICE_URL || 'http://localhost:8096',
  ENTITY_ENGINE_URL: process.env.ENTITY_ENGINE_URL || 'http://localhost:8094',
  CUSTOMER_ENTITY_SERVICE_URL: process.env.CUSTOMER_ENTITY_SERVICE_URL || 'http://localhost:8094',
  OPS_ENTITY_SERVICE_URL: process.env.OPS_ENTITY_SERVICE_URL || 'http://localhost:8094',
  industryConfig: industryConfig
}

async function build () {
  const app = fastify({
    logger: {
      level: 'info',
    },
    trustProxy: config.TRUST_PROXY,
    // FR-8.2: the industry-config upload cap is 2 MiB (demo-control-api's
    // bodyLimit). Fastify's implicit default here is 1 MiB, which would 413 a
    // large overlay at the gateway before it reached demo-control — so match it.
    bodyLimit: 2 * 1024 * 1024,
  })

  // FR-9.10: failed admin logins are rate limited per client address.
  const adminLoginLimiter = createLoginLimiter({
    maxAttempts: config.ADMIN_LOGIN_MAX_ATTEMPTS,
    windowMs: config.ADMIN_LOGIN_WINDOW_MS,
  })
  app.decorate('adminLoginLimiter', adminLoginLimiter)

  // Phase 2 (FR-3.2/FR-4.3): the gateway's view of the loaded industries.
  // Polls demo-control's runtime config feed; the deploy-time ConfigMap
  // config seeds it so entity routing works before the first poll answers.
  const industryRegistry = new IndustryRegistry({
    feedUrl: config.DEMO_CONTROL_API_URL,
    pollMs: config.INDUSTRY_FEED_POLL_MS,
    logger: app.log,
    seedRows: industryConfig && industryConfig.id
      ? [{ industry_id: industryConfig.id, config: industryConfig, is_default: true }]
      : [],
  })
  app.decorate('industryRegistry', industryRegistry)
  industryRegistry.start()
  app.addHook('onClose', async () => industryRegistry.stop())

  // FR-3.2: every /api/v1 request carries its industry. A missing header
  // resolves to the default industry; an unknown one gets a 400 with a clear
  // message (that 400 is also how a tab whose industry was removed learns to
  // fall back — FR-7.2). The public industry routes and /industry-assets/
  // skip the check: they are what a tab uses to FIND a valid industry.
  app.addHook('onRequest', async (request, reply) => {
    const path = request.url.split('?')[0]
    if (!path.startsWith('/api/v1/') || isIndustryExemptPath(path)) return
    const resolution = industryRegistry.resolveIndustry(request.headers['x-meridian-industry'])
    if (resolution.error === 'unknown_industry') {
      request.log.warn({ event: 'industry_request', result: 'unknown_industry', industry_id: resolution.id }, 'unknown industry header')
      return reply.code(400).send({
        error: 'Unknown industry',
        message: `Industry "${resolution.id}" is not loaded on this instance — remove the ?industry= parameter or pick a loaded industry`,
      })
    }
    // resolution.error === 'no_default_industry' is the degenerate state
    // (nothing loaded, no header): route without an industry rather than
    // failing every request; the registry logs and the feed fixes it.
    request.meridianIndustry = resolution.id || null
  })

  app.addContentTypeParser('*', { parseAs: 'buffer' }, (req, body, done) => {
    done(null, body)
  })

  await app.register(cors, {
    origin: '*',
    methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
    allowedHeaders: '*',
  })

  await app.register(sensible)

  await app.register(authPlugin, { config })

  // Root hooks/routes must be added before the route plugins are registered, or
  // Fastify's encapsulation leaves those routes without them.
  app.addHook('onRequest', async (request) => {
    request.log.info({ method: request.method, url: request.url }, 'incoming request')
  })
  // Uniform fault agent (libs/fault-agent): /admin/faults + HTTP faults on the gateway's own span.
  createFaultAgent({ serviceName: 'api-gateway' }).installFastify(app)

  await app.register(healthRoutes, { config })
  await app.register(authRoutes, { config })
  // FR-7.1: public industry discovery (GET /api/v1/industries,
  // GET /api/v1/industries/:id/config) — registered before the /api/v1/*
  // proxy wildcard; Fastify's router prefers these static/parametric routes.
  await app.register(publicIndustryRoutes, { industryRegistry })
  await app.register(proxyRoutes, { config, industryRegistry })

  return app
}

async function start () {
  // FR-9.1 fail-fast: refuse to run without a per-install signing secret, and
  // name the fix in the startup error (AC-12).
  if (!config.JWT_SECRET || config.JWT_SECRET=== JWT_SECRET_DEFAULT) {
    console.error(
      'FATAL: api-gateway JWT_SECRET is missing or equals the built-in default. ' +
      'Tokens signed with the repo default would be accepted by every Meridian ' +
      'install. Run ./scripts/deploy.sh upgrade to generate the per-install ' +
      'signing secret (local dev: set JWT_SECRET to a random 256-bit value).'
    )
    process.exit(1)
  }
  let app
  try {
    app = await build()
    await app.listen({ port: Number(config.PORT), host: '0.0.0.0' })
    app.log.info(`Meridian API Gateway running on port ${config.PORT}`)
  } catch (err) {
    if (app) {
      app.log.error(err)
    } else {
      console.error(err)
    }
    process.exit(1)
  }
}

module.exports = { build, config }
if (require.main === module) start()
