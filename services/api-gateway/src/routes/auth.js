"use strict"

const { request: undiciRequest } = require('undici')

async function authRoutes (fastify, opts) {
  const config = opts.config

  fastify.get('/api/v1/auth/me', async (request, reply) => {
    const identityServiceUrl = config.IDENTITY_SERVICE_URL || config.CUSTOMER_ENTITY_SERVICE_URL || config.CITIZEN_SERVICE_URL
    try {
      const res = await undiciRequest(`${identityServiceUrl}/api/v1/auth/me`, {
        method: 'GET',
        headers: { 
          'Authorization': request.headers.authorization,
          'content-type': 'application/json' 
        },
        headersTimeout: 5000,
        bodyTimeout: 5000,
      })
      if (res.statusCode >= 200 && res.statusCode < 300) {
        return reply.code(200).send(await res.body.json())
      }
      await res.body.text().catch(() => {})
      return reply.code(res.statusCode).send({ error: 'Identity service error' })
    } catch (err) {
      request.log.error({ err: err.message }, 'auth /me upstream failed')
      return reply.code(502).send({ error: 'Authentication service unavailable' })
    }
  })

  fastify.post('/api/v1/auth/login', async (request, reply) => {
    const { username, password } = request.body || {}
    if (!username || !password) return reply.code(400).send({ error: 'username and password are required' })

    if (username === config.AUTH_USERNAME && password === config.AUTH_PASSWORD) {
      const token = fastify.jwt.sign({ sub: username, role: 'operator' }, { expiresIn: '8h' })
      return reply.code(200).send({ token, user: { username, role: 'operator' } })
    }

    // FR-9.4: the admin account is not the basic-auth operator above — its
    // bcrypt hash lives in demo-control-api's database (one per install).
    // Forward the credentials to demo-control's internal login endpoint and
    // mint the admin JWT here: the `sv` claim carries the store's session
    // version, so a password change/reset revokes outstanding admin sessions
    // without a restart (FR-9.7).
    if (username === config.ADMIN_USERNAME) {
      // FR-9.10: failed admin logins are rate limited per client address.
      // The gateway sets trustProxy (helm TRUST_PROXY) so request.ip is the
      // real client behind the ingress, not the load balancer's address.
      const limiter = fastify.adminLoginLimiter
      const gate = limiter ? limiter.check(request.ip) : { allowed: true, retryAfterSec: 0 }
      if (!gate.allowed) {
        request.log.warn({ event: 'admin_login', result: 'rate_limited', ip: request.ip }, 'admin login rate limited')
        return reply.code(429)
          .header('retry-after', String(gate.retryAfterSec))
          .send({ error: 'Too many failed admin login attempts', message: 'Too many failed admin login attempts — retry later' })
      }
      request.log.info({ event: 'admin_login', result: 'attempt', ip: request.ip }, 'admin login attempt')
      try {
        const res = await undiciRequest(`${config.DEMO_CONTROL_API_URL}/internal/admin/login`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ username, password }),
          headersTimeout: 5000,
          bodyTimeout: 5000,
        })
        const text = await res.body.text()
        if (res.statusCode === 400 || res.statusCode === 401) {
          if (limiter) limiter.recordFailure(request.ip)
          request.log.warn({ event: 'admin_login', result: 'fail', ip: request.ip }, 'admin login failed')
          return reply.code(401).send({ error: 'Invalid credentials' })
        }
        if (res.statusCode < 200 || res.statusCode >= 300) {
          request.log.error({ status: res.statusCode }, 'admin login upstream returned non-2xx')
          return reply.code(502).send({ error: 'Admin authentication unavailable' })
        }
        let up = {}
        try { up = JSON.parse(text) } catch (err) { request.log.error({ err: err.message }, 'admin login upstream returned malformed JSON') }
        const sessionVersion = typeof up.session_version === 'number' ? up.session_version : 1
        if (limiter) limiter.recordSuccess(request.ip)
        request.log.info({ event: 'admin_login', result: 'success', ip: request.ip }, 'admin login succeeded')
        const token = fastify.jwt.sign({ sub: username, role: 'admin', sv: sessionVersion }, { expiresIn: '8h' })
        return reply.code(200).send({ token, user: { username, role: 'admin', session_version: sessionVersion } })
      } catch (err) {
        request.log.error({ err: err.message }, 'admin login upstream failed')
        return reply.code(502).send({ error: 'Authentication service unavailable' })
      }
    }

    const identityServiceUrl = config.IDENTITY_SERVICE_URL || config.CUSTOMER_ENTITY_SERVICE_URL || config.CITIZEN_SERVICE_URL
    try {
      const res = await undiciRequest(`${identityServiceUrl}/api/v1/auth/login`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ email: username, password }),
        headersTimeout: 5000,
        bodyTimeout: 5000,
      })
      if (res.statusCode >= 200 && res.statusCode < 300) {
        const identity = await res.body.json()
        const token = fastify.jwt.sign({ sub: identity.identity_id, role: 'customer' }, { expiresIn: '8h' })
        return reply.code(200).send({
          token,
          user: { id: identity.identity_id, username: identity.email, name: identity.name, role: 'customer' },
        })
      }
      await res.body.text().catch(() => {})
      return reply.code(401).send({ error: 'Invalid credentials' })
    } catch (err) {
      request.log.error({ err: err.message }, 'identity login upstream failed')
      return reply.code(502).send({ error: 'Authentication service unavailable' })
    }
  })

  fastify.get('/api/v1/auth/verify', { preHandler: [fastify.authenticateOps] }, async (request, reply) => {
    return reply.code(200).send({ valid: true, sub: request.user.sub })
  })
}

module.exports = authRoutes
