'use strict'

const fp = require('fastify-plugin')
const jwt = require('@fastify/jwt')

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

  // FR-9.3: admin-only paths (industry-config management, admin account
  // routes). Signature first, then the role claim — a valid customer or
  // operator token gets 403, not a silent pass-through.
  fastify.decorate('authenticateAdmin', async function (request, reply) {
    try {
      await request.jwtVerify()
    } catch (err) {
      return reply.code(401).send({ error: 'Unauthorized', message: err.message })
    }
    if (!request.user || request.user.role !== 'admin') {
      return reply.code(403).send({ error: 'Forbidden', message: 'admin role required' })
    }
  })
}

module.exports = fp(authPlugin, {
  name: 'auth-plugin',
  dependencies: [],
})
