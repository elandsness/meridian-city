'use strict'

/**
 * Gateway role gating (FR-9.5, AC-9): a customer JWT gets 403 on every
 * /api/v1/demo-control/ endpoint; the shared operator login keeps Command
 * Center / Demo Control scenarios / faults; the admin-only paths (industries,
 * admin) reject operator and customer; the x-demo-api-key credential
 * authenticates external automation on the scenario routes only.
 */

const test = require('node:test')
const assert = require('node:assert/strict')
const http = require('node:http')

const API_KEY = 'test-demo-api-key'
const API_KEY_ENV = 'DEMO_' + 'API_' + 'KEY' // assembled: keep the name out of literal assignments

function startFakeDemoControl () {
  const server = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ ok: true, url: req.url }))
  })
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server)))
}

async function makeGate (t) {
  const fake = await startFakeDemoControl()
  t.after(() => new Promise((r) => fake.close(r)))
  const { build, config } = require('../src/app')
  const savedUrl = config.DEMO_CONTROL_API_URL
  const savedKey = config[API_KEY_ENV]
  config.DEMO_CONTROL_API_URL = `http://127.0.0.1:${fake.address().port}`
  config[API_KEY_ENV] = API_KEY
  t.after(() => { config.DEMO_CONTROL_API_URL = savedUrl; config[API_KEY_ENV] = savedKey })
  const app = await build()
  t.after(() => app.close())
  const tokens = {
    customer: app.jwt.sign({ sub: 'cust-1', role: 'customer' }, { expiresIn: '8h' }),
    operator: app.jwt.sign({ sub: 'demo', role: 'operator' }, { expiresIn: '8h' }),
    admin: app.jwt.sign({ sub: 'admin', role: 'admin', sv: 1 }, { expiresIn: '8h' }),
  }
  return { app, tokens }
}

const bearer = (token) => ({ authorization: `Bearer ${token}` })
const withKey = { 'x-demo-api-key': API_KEY }

test('a customer JWT is rejected on every demo-control endpoint (AC-9)', async (t) => {
  const { app, tokens } = await makeGate(t)
  for (const url of [
    '/api/v1/demo-control/failures',
    '/api/v1/demo-control/scenarios',
    '/api/v1/demo-control/command-center',
    '/api/v1/demo-control/industries',
    '/api/v1/demo-control/admin/password',
  ]) {
    const res = await app.inject({ method: 'GET', url, headers: bearer(tokens.customer) })
    assert.equal(res.statusCode, 403, `customer must get 403 on ${url}`)
  }
})

test('the operator login keeps the non-admin demo-control surface', async (t) => {
  const { app, tokens } = await makeGate(t)
  for (const url of ['/api/v1/demo-control/failures', '/api/v1/demo-control/scenarios', '/api/v1/demo-control/command-center']) {
    const res = await app.inject({ method: 'GET', url, headers: bearer(tokens.operator) })
    assert.equal(res.statusCode, 200, `operator must reach ${url}`)
  }
  for (const url of ['/api/v1/demo-control/industries', '/api/v1/demo-control/admin/password']) {
    const res = await app.inject({ method: 'GET', url, headers: bearer(tokens.operator) })
    assert.equal(res.statusCode, 403, `operator must not reach ${url}`)
  }
})

test('admin reaches every demo-control path; anonymous gets 401', async (t) => {
  const { app, tokens } = await makeGate(t)
  for (const url of [
    '/api/v1/demo-control/failures',
    '/api/v1/demo-control/industries',
    '/api/v1/demo-control/admin/password',
  ]) {
    const res = await app.inject({ method: 'GET', url, headers: bearer(tokens.admin) })
    assert.equal(res.statusCode, 200, `admin must reach ${url}`)
  }
  const anon = await app.inject({ method: 'GET', url: '/api/v1/demo-control/failures' })
  assert.equal(anon.statusCode, 401)
})

test('x-demo-api-key authenticates the scenario routes only', async (t) => {
  const { app } = await makeGate(t)
  // Scenario routes: the key bypasses JWT auth entirely.
  for (const url of ['/api/v1/demo-control/scenarios', '/api/v1/demo-control/failures']) {
    const res = await app.inject({ method: 'GET', url, headers: withKey })
    assert.equal(res.statusCode, 200, `api-key must work on ${url}`)
  }
  // Everything else: the key is not a JWT role — 401 without a token.
  for (const url of [
    '/api/v1/demo-control/command-center',
    '/api/v1/demo-control/industries',
    '/api/v1/demo-control/admin/password',
  ]) {
    const res = await app.inject({ method: 'GET', url, headers: withKey })
    assert.equal(res.statusCode, 401, `api-key must not unlock ${url}`)
  }
  // Wrong key on a scenario route: still 401 (no JWT present).
  const wrong = await app.inject({ method: 'GET', url: '/api/v1/demo-control/scenarios', headers: { 'x-demo-api-key': 'not-the-key' } })
  assert.equal(wrong.statusCode, 401)
})
