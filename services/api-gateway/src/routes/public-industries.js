'use strict'

/**
 * FR-7.1: public industry discovery — what a browser tab uses to FIND the
 * loaded industries and fetch one industry's browser-safe config, with no
 * admin session. Backed by the gateway's own registry snapshot (its copy of
 * the demo-control feed), so these routes need no upstream call and no
 * credentials; they are GET-only by design.
 *
 * The admin write surface stays behind /api/v1/demo-control/industries
 * (gateway route table: requiresAuth + admin role; demo-control enforces its
 * own session check on top). Fastify's router prefers the static/parametric
 * routes registered here over the /api/v1/* proxy wildcard, so the public
 * read shape never shadows the admin one.
 */
async function publicIndustryRoutes (fastify, opts) {
  const registry = opts.industryRegistry
  if (!registry) throw new Error('publicIndustryRoutes requires industryRegistry')

  // FR-7.1: the picker — which industries this instance has loaded.
  fastify.get('/api/v1/industries', async (_request, reply) => {
    const snap = registry.snapshot()
    const items = registry.loadedIds().map((id) => ({
      industry_id: id,
      is_default: id === snap.defaultId,
    }))
    return reply.code(200).send({ items, config_version: snap.version })
  })

  // FR-7.1: one industry's config, in place of the static /config.json.
  fastify.get('/api/v1/industries/:id/config', async (request, reply) => {
    const id = request.params.id
    if (!registry.isLoaded(id)) {
      return reply.code(404).send({
        error: 'Unknown industry',
        message: `Industry "${id}" is not loaded on this instance — pick one from GET /api/v1/industries`,
      })
    }
    return reply.code(200).send(browserSafe(registry.configFor(id) || {}))
  })
}

/**
 * The browser-safe projection of an uploaded industry config: the same keys
 * the industry-configmap ConfigMap omits from config.json — data, routing and
 * dynatrace are backend-only mechanism config and must not reach browsers
 * through this route either (helm/templates/industry-configmap.yaml).
 * Shallow-copied: the registry snapshot is immutable and shared.
 */
function browserSafe (config) {
  const out = Object.assign({}, config)
  delete out.data
  delete out.routing
  delete out.dynatrace
  return out
}

module.exports = publicIndustryRoutes
module.exports.browserSafe = browserSafe