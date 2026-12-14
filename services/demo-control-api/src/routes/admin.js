'use strict'

/**
 * Admin account routes (FR-9). Two trust domains:
 *
 * Internal — reachable in-cluster only. The gateway's route table only matches
 * /api/v1/*, so these paths are never proxied to browsers:
 *   POST /internal/admin/login            the gateway login dispatcher's admin branch (FR-9.4)
 *   POST /internal/admin/reset-password  scripts/reset-admin-password.sh via kubectl exec (FR-9.8)
 *
 * JWT — demo-control-api verifies the signature itself with the same per-install
 * signing secret the gateway signs with, and checks the session-version claim
 * (FR-9.7); it never relies on the gateway having checked the role:
 *   POST /api/v1/admin/password           change password (current + new)
 *
 * Error bodies carry both `error` and `message` (docs/API_CONVENTIONS.md §4);
 * passwords and tokens are never logged (FR-8.4).
 */

const { errors } = require('../admin/store')

const LOOPBACK = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1'])
function isLoopback (addr) {
  return typeof addr === 'string' && LOOPBACK.has(addr)
}

function sendError (reply, code, message) {
  return reply.code(code).send({ error: message, message })
}

function mapStoreError (request, reply, err) {
  if (err instanceof errors.AdminAuthError) {
    request.log.warn({ event: 'admin_auth', result: 'fail' }, 'admin authentication failed')
    return sendError(reply, 401, err.message)
  }
  if (err instanceof errors.AdminSessionRevokedError) {
    request.log.warn({ event: 'admin_auth', result: 'session_revoked' }, 'admin session revoked')
    return sendError(reply, 401, err.message)
  }
  if (err instanceof errors.AdminValidationError) {
    return sendError(reply, 400, err.message)
  }
  if (err instanceof errors.AdminUnavailableError) {
    request.log.error({ event: 'admin_auth', result: 'unavailable', error: err.message }, 'admin store unavailable')
    return sendError(reply, 503, 'Admin store unavailable — database not ready')
  }
  throw err
}

async function adminRoutes (fastify) {
  const store = fastify.adminStore

  // --- internal: gateway login dispatcher (FR-9.4) -------------------------
  fastify.post('/internal/admin/login', async (request, reply) => {
    const body = request.body || {}
    const username = typeof body.username === 'string' ? body.username : ''
    const password = typeof body.password === 'string' ? body.password : ''
    if (!username || !password) return sendError(reply, 400, 'username and password are required')
    try {
      const result = await store.login({ username, password })
      request.log.info({ event: 'admin_login', username, result: 'ok' }, 'admin login')
      return reply.code(200).send({ session_version: result.session_version })
    } catch (err) {
      return mapStoreError(request, reply, err)
    }
  })

  // --- internal: reset script (FR-9.8) ------------------------------------
  // Loopback only. The endpoint needs no credentials and returns the new
  // password, so it must not be reachable over the pod network: the cluster is
  // shared by many installs. scripts/reset-admin-password.sh reaches it with
  // `kubectl exec` -> localhost, which is the only legitimate caller. The socket
  // address is used (not request.ip) so no forwarded header can spoof it.
  fastify.post('/internal/admin/reset-password', async (request, reply) => {
    if (!isLoopback(request.socket && request.socket.remoteAddress)) {
      request.log.warn({ event: 'admin_password_reset', result: 'refused_non_loopback' }, 'admin reset refused: non-loopback caller')
      return sendError(reply, 403, 'reset-password is only reachable from inside the pod (use scripts/reset-admin-password.sh)')
    }
    const body = request.body || {}
    try {
      const result = await store.resetPassword({ password: body.password })
      request.log.info({ event: 'admin_password_reset', username: 'admin', result: 'ok', session_version: result.session_version }, 'admin password reset via internal endpoint')
      return reply.code(200).send({ session_version: result.session_version, password: result.password })
    } catch (err) {
      return mapStoreError(request, reply, err)
    }
  })

  // --- JWT-protected: password change (FR-9.7) ------------------------------
  fastify.post('/api/v1/admin/password', async (request, reply) => {
    if (!fastify.jwt) {
      return sendError(reply, 503, 'Admin JWT verification not configured (JWT_SECRET missing)')
    }
    let payload
    try {
      payload = await request.jwtVerify()
    } catch (err) {
      return sendError(reply, 401, 'Unauthorized')
    }
    if (!payload || payload.role !== 'admin') {
      return sendError(reply, 403, 'Admin role required')
    }
    const body = request.body || {}
    try {
      const result = await store.changePassword({
        currentPassword: body.current_password,
        newPassword: body.new_password,
        sessionVersion: payload.sv,
      })
      // The change response carries a freshly signed JWT with the new session
      // version, so the changing session stays valid (FR-9.7).
      const token = fastify.jwt.sign({ sub: 'admin', role: 'admin', sv: result.session_version }, { expiresIn: '8h' })
      return reply.code(200).send({ token, user: { username: 'admin', role: 'admin' }, session_version: result.session_version })
    } catch (err) {
      return mapStoreError(request, reply, err)
    }
  })
}

module.exports = adminRoutes
module.exports.default = adminRoutes
