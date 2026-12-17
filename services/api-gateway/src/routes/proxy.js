"use strict"

const { request: undiciRequest } = require('undici')
const { v4: uuidv4 } = require('uuid')

class RouteResolver {
  constructor(config, industryRegistry) {
    this.config = config;
    this.industryRegistry = industryRegistry || null;
    
    this.systemRoutes = [
      {
        prefix: '/api/v1/auth',
        target: config.IDENTITY_SERVICE_URL,
        serviceName: 'identity-service',
        requiresAuth: false,
      },
      {
        prefix: '/api/v1/identity',
        target: config.IDENTITY_SERVICE_URL,
        serviceName: 'identity-service',
        requiresAuth: false,
      },
      {
        prefix: '/api/v1/workflow',
        target: config.WORKFLOW_SERVICE_URL,
        serviceName: 'workflow-service',
        requiresAuth: false,
      },
      {
        prefix: '/api/v1/service-requests',
        target: config.WORKFLOW_SERVICE_URL,
        serviceName: 'workflow-service',
        requiresAuth: false,
      },
      {
        prefix: '/api/v1/transaction',
        target: config.TRANSACTION_SERVICE_URL,
        serviceName: 'transaction-service',
        requiresAuth: false,
      },
      {
        prefix: '/api/v1/journeys',
        target: config.JOURNEY_SERVICE_URL,
        serviceName: 'journey-service',
        requiresAuth: false,
      },
      {
        prefix: '/api/v1/iot',
        target: config.IOT_SIMULATOR_URL,
        serviceName: 'iot-simulator',
        requiresAuth: false,
      },
      {
        prefix: '/api/v1/chat',
        target: config.AI_SERVICE_URL,
        serviceName: 'ai-service',
        requiresAuth: false,
      },
      {
        prefix: '/api/v1/news',
        target: config.NEWS_TICKER_SERVICE_URL,
        serviceName: 'news-ticker-service',
        requiresAuth: false,
      },
      {
        prefix: '/api/v1/weather',
        target: config.WEATHER_SERVICE_URL,
        serviceName: 'weather-service',
        requiresAuth: false,
      },
      {
        // FR-1/FR-9.5: the Demo Config Manager — admin only. Browser path
        // /api/v1/demo-control/industries* -> demo-control /api/v1/industries*.
        prefix: '/api/v1/demo-control/industries',
        target: config.DEMO_CONTROL_API_URL,
        serviceName: 'demo-control',
        requiresAuth: true,
        requiresRole: 'admin',
        rewritePrefix: '/api/v1/industries',
      },
      {
        // FR-9.3: admin-only demo-control paths get the role gate. Listed
        // before the generic demo-control entry — resolve() takes the first
        // prefix match, so the longer prefix must come first. The rewrite
        // maps /api/v1/demo-control/admin/<x> -> demo-control /api/v1/admin/<x>.
        prefix: '/api/v1/demo-control/admin',
        target: config.DEMO_CONTROL_API_URL,
        serviceName: 'demo-control',
        requiresAuth: true,
        requiresRole: 'admin',
        rewritePrefix: '/api/v1/admin',
      },
      {
        prefix: '/api/v1/demo-control',
        target: config.DEMO_CONTROL_API_URL,
        serviceName: 'demo-control',
        requiresAuth: true,
        // AC-9: a customer JWT gets 403 on every /api/v1/demo-control/
        // endpoint; the shared operator login keeps Command Center / Demo
        // Control / faults. The x-demo-api-key credential authenticates
        // external automation on the scenario routes only (FR-9.5) — never
        // the admin paths above, and never the rest of demo-control.
        requiresRole: 'operator',
        allowApiKey: true,
        apiKeyPaths: ['/api/v1/demo-control/scenarios', '/api/v1/demo-control/failures'],
        rewritePrefix: '/api/v1',
      },
      {
        prefix: '/api/v1/messages',
        target: config.NOTIFICATION_SERVICE_URL,
        serviceName: 'notification-service',
        requiresAuth: false,
      },
      {
        // FR-7.1: public industry discovery — GET /api/v1/industries (the
        // loaded picker) and GET /api/v1/industries/{id}/config. Served
        // locally from the registry snapshot: no upstream, no auth. A
        // first-class table entry like every other route; the handler
        // dispatches on `local`. The write surface stays behind the
        // admin-gated demo-control entry above.
        prefix: '/api/v1/industries',
        target: null,
        local: 'publicIndustries',
        serviceName: 'api-gateway',
        requiresAuth: false,
      },
      {
        // Industry theme assets (hero images, logos, map backgrounds). Plan
        // §14: demo-control-api owns "asset fetch and serving" — forwarded
        // there like every other upstream path.
        prefix: '/industry-assets',
        target: config.DEMO_CONTROL_API_URL,
        serviceName: 'demo-control',
        requiresAuth: false,
      },
    ]

    this.domainMap = {
      'customer': 'CUSTOMER_ENTITY_SERVICE_URL',
      'ops': 'OPS_ENTITY_SERVICE_URL',
      'journey': 'JOURNEY_SERVICE_URL',
      'identity': 'IDENTITY_SERVICE_URL'
    }
  }

  resolve(path, industryId) {
    const systemMatch = this.systemRoutes.find(r => path.startsWith(r.prefix));
    if (systemMatch) return systemMatch;

    let entityType = null;
    let isDirectPath = false;

    if (path.startsWith('/api/v1/entities/')) {
      entityType = path.replace('/api/v1/entities/', '').split('/')[0];
    } else if (path.startsWith('/api/v1/')) {
      const parts = path.replace('/api/v1/', '').split('/');
      if (parts.length > 0 && parts[0]) {
        entityType = parts[0];
        isDirectPath = true;
      }
    }

    // FR-5.4: the owning service is resolved by (industry_id, entity_type) →
    // domain — two industries can use the same entity type name with
    // different owners. The request's industry config comes from the runtime
    // registry; the deploy-time ConfigMap config is the fallback for the
    // degenerate state where nothing is loaded yet.
    const entities = (industryId && this.industryRegistry)
      ? this.industryRegistry.entitiesFor(industryId)
      : (this.config.industryConfig?.entities || {});

    if (entityType && entities[entityType]) {
      const entityDef = entities[entityType];
      const domain = entityDef.domain;
      const targetKey = this.domainMap[domain];
      const target = this.config[targetKey];

      if (target) {
        return {
          prefix: isDirectPath ? `/api/v1/${entityType}` : `/api/v1/entities/${entityType}`,
          target: target,
          serviceName: domain + '-service',
          requiresAuth: false,
          rewritePrefix: this.getRewritePrefix(domain, entityType)
        };
      }
    }

    return null;
  }

  getRewritePrefix(domain, type) {
    if (domain === 'journey') return '/api/v1/journeys';
    if (domain === 'identity') return '/api/v1/identity';
    return undefined; 
  }
}

function buildUpstreamHeaders (originalHeaders, requestId, industryId) {
  const headers = Object.assign({}, originalHeaders)
  delete headers['host']
  delete headers['connection']
  delete headers['transfer-encoding']
  delete headers['content-length']
  headers['connection'] = 'close'
  headers['x-request-id'] = requestId
  headers['x-meridian-gateway'] = 'true'
  // FR-3.2: the gateway normalizes the industry — a request that arrived
  // without the header carries the default industry upstream, so every
  // downstream service sees one consistent X-Meridian-Industry value.
  if (industryId) headers['x-meridian-industry'] = industryId
  return headers
}

async function proxyRoutes (fastify, opts) {
  const config = opts.config
  const resolver = new RouteResolver(config, opts.industryRegistry || null)

  const preHandler = async (request, reply) => {
    const path = request.url.split('?')[0]
    const route = resolver.resolve(path, request.meridianIndustry)
    if (!route || !route.requiresAuth) return

    if (route.allowApiKey && config.DEMO_API_KEY && request.headers['x-demo-api-key'] === config.DEMO_API_KEY &&
        (!route.apiKeyPaths || route.apiKeyPaths.some((p) => path.startsWith(p)))) {
      return
    }
    if (route.requiresRole) {
      return fastify.requireRole(request, reply, route.requiresRole)
    }
    return fastify.authenticateOps(request, reply)
  }

  const handler = async (request, reply) => {
    const rawUrl = request.url
    const path = rawUrl.split('?')[0]

    // R1(b): the gateway is the cluster's front door -- reject path traversal
    // (raw '..' segments would otherwise be forwarded upstream verbatim) and
    // never route /internal/* (in-cluster callers only, NetworkPolicy).
    if (path.includes('..') || path.startsWith('/internal')) {
      return reply.code(400).send({ error: 'invalid path' })
    }
    const queryString = rawUrl.includes('?') ? rawUrl.slice(rawUrl.indexOf('?')) : ''

    const route = resolver.resolve(path, request.meridianIndustry)

    if (!route) {
      return reply.code(404).send({ error: 'No upstream route configured for this path' })
    }

    // FR-7.1: the public industry routes are served locally from the registry
    // snapshot -- first-class table entries with no upstream of their own.
    if (route.local === 'publicIndustries') {
      return servePublicIndustries(request, reply, resolver)
    }

    let upstreamPath
      if (route.rewritePrefix !== undefined) {
        const remainder = path.slice(route.prefix.length)
        upstreamPath = route.rewritePrefix + remainder
      } else {
        upstreamPath = path
      }

      const targetUrl = `${route.target}${upstreamPath}${queryString}`
      const requestId = uuidv4()

      request.log.info(
        { method: request.method, targetUrl, requestId, service: route.serviceName, industry: request.meridianIndustry },
        'proxying request'
      )

      const upstreamHeaders = buildUpstreamHeaders(request.headers, requestId, request.meridianIndustry)

      const methodsWithBody = ['POST', 'PUT', 'PATCH']
      const sendBody = methodsWithBody.includes(request.method.toUpperCase())
      let upstreamBody
      if (sendBody && request.body != null) {
        if (typeof request.body === 'string' || Buffer.isBuffer(request.body)) {
          upstreamBody = request.body
        } else {
          upstreamBody = JSON.stringify(request.body)
        }
      }

      try {
        const upstreamResponse = await undiciRequest(targetUrl, {
          method: request.method,
          headers: upstreamHeaders,
          body: upstreamBody,
          headersTimeout: 30000,
          bodyTimeout: 30000,
        })

        reply.code(upstreamResponse.statusCode)
        const skipHeaders = new Set(['transfer-encoding', 'connection', 'keep-alive'])
        for (const [key, value] of Object.entries(upstreamResponse.headers)) {
          if (!skipHeaders.has(key.toLowerCase())) {
            reply.header(key, value)
          }
        }

        return reply.send(upstreamResponse.body)
      } catch (err) {
        request.log.error(
          { err: err.message, service: route.serviceName, targetUrl },
          'upstream request failed'
        )
        return reply.code(502).send({
          error: 'Service unavailable',
          service: route.serviceName,
        })
      }
  }

  fastify.route({
    method: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS', 'HEAD'],
    url: '/api/v1/*',
    preHandler,
    handler,
  })
  // Plan §14: /industry-assets/ is a first-class gateway path. It does not
  // match the /api/v1/* wildcard, so it gets the same resolver-driven
  // preHandler/handler; the table entry forwards to demo-control-api, which
  // owns "asset fetch and serving" (until that lands there, its 404 passes
  // through unchanged).
  fastify.route({ method: ['GET', 'HEAD'], url: '/industry-assets', preHandler, handler })
  fastify.route({ method: ['GET', 'HEAD'], url: '/industry-assets/*', preHandler, handler })
}

/**
 * FR-7.1: GET /api/v1/industries (the loaded picker) and
 * GET /api/v1/industries/{id}/config — served locally from the registry
 * snapshot. Read-only by design: any other method is a 405; the write
 * surface stays behind the admin-gated demo-control routes.
 */
function servePublicIndustries (request, reply, resolver) {
  const method = request.method.toUpperCase()
  if (method !== 'GET' && method !== 'HEAD') {
    return reply.code(405).send({
      error: 'Method Not Allowed',
      message: 'The public industry routes are read-only — manage configs under /api/v1/demo-control/industries',
    })
  }
  const registry = resolver.industryRegistry
  if (!registry) {
    return reply.code(503).send({ error: 'Industry registry unavailable' })
  }
  const rest = request.url.split('?')[0].slice('/api/v1/industries'.length)
  if (rest === '' || rest === '/') {
    const snap = registry.snapshot()
    const items = registry.loadedIds().map((id) => ({
      industry_id: id,
      is_default: id === snap.defaultId,
    }))
    return reply.code(200).send({ items, config_version: snap.version })
  }
  const m = rest.match(/^\/([^/]+)\/config$/)
  if (m) {
    const id = decodeURIComponent(m[1])
    if (!registry.isLoaded(id)) {
      return reply.code(404).send({
        error: 'Unknown industry',
        message: `Industry "${id}" is not loaded on this instance — pick one from GET /api/v1/industries`,
      })
    }
    const out = browserSafeConfig(registry.configFor(id) || {})
    // FR-7.6: the industry's agentless RUM tag settings ride the browser config
    // so the SPA can load its agent at runtime — nginx no longer injects a
    // static snippet for public-portal. Absent (undefined) until the
    // industry-scope provisioner reports a tag for this industry.
    const rumTag = registry.rumTagFor(id)
    if (rumTag) out.rum_tag = rumTag
    return reply.code(200).send(out)
  }
  return reply.code(404).send({
    error: 'Unknown path',
    message: 'Public industry routes: GET /api/v1/industries or GET /api/v1/industries/{id}/config',
  })
}

/**
 * Browser-safe projection of an uploaded industry config: the same keys the
 * industry-configmap ConfigMap omits from config.json — data, routing and
 * dynatrace are backend-only mechanism config (helm/templates/industry-configmap.yaml).
 * Shallow copy: the registry snapshot is immutable and shared.
 */
function browserSafeConfig (config) {
  const out = Object.assign({}, config)
  delete out.data
  delete out.routing
  delete out.dynatrace
  return out
}

module.exports = proxyRoutes
