'use strict'

const fp = require('fastify-plugin')
const jwt = require('@fastify/jwt')

// FR-9.5: role hierarchy for the gateway's minimum-role gates.
const ROLE_RANK = Object.freeze({ customer: 0, operator: 1, admin: 2 })

async function authPlugin (fastify, opts) {
  const secret = opts.config.JWT_SECRET

  await fastify.register(jwt, {
    secret,
  })

  fastify.decorate('authenticateOps', async function (request, reply) {
    try {
      await request.jwtVerify()
    } catch (err) {
      reply.code(401).send({ error: 'Unauthorized', message: err.message })
    }
  })

  // FR-9.5/AC-9: minimum-role gate, checked server-side on every gated route
  // (not hidden in the UI). Signature first (401), then the rank of the role
  // claim (403) — a customer token never slides past an 'operator' gate and
  // an operator token never past an 'admin' one.
  fastify.decorate('requireRole', async function (request, reply, minRole) {
    try {
      await request.jwtVerify()
    } catch (err) {
      return reply.code(401).send({ error: 'Unauthorized', message: err.message })
    }
    const rank = request.user ? ROLE_RANK[request.user.role] : undefined
    if (rank === undefined || rank < ROLE_RANK[minRole]) {
      return reply.code(403).send({ error: 'Forbidden', message: `${minRole} role required` })
    }
  })
}

module.exports = fp(authPlugin, {
  name: 'auth-plugin',
  dependencies: [],
})
