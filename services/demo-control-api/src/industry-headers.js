'use strict'

/**
 * FR-3.2: forward the caller's X-Meridian-Industry header to downstream
 * industry-scoped services (today: iot-simulator's header-scoped admin API).
 *
 * The gateway resolves/validates the header on every non-exempt /api/v1 path
 * (missing => default industry, unknown => 400 at the edge), so behind the
 * gateway this is trivial. Absent here means a direct in-cluster call, which
 * the service resolves to its own default industry -- the legacy scenario-shim
 * path keeps working unchanged.
 *
 * @param {import('fastify').FastifyRequest} request
 * @returns {object|undefined} extra headers for the proxy helpers (undefined
 *   = unchanged behavior for existing callers)
 */
function industryHeaders (request) {
  const id = request.headers['x-meridian-industry']
  return typeof id === 'string' && id ? { 'x-meridian-industry': id } : undefined
}

module.exports = { industryHeaders }