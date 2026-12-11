'use strict'

/**
 * Gateway admin login branch + role gate (FR-9.3/FR-9.4).
 *
 * The admin account's bcrypt hash lives in demo-control-api's database; the
 * gateway forwards login for username 'admin' to demo-control's internal
 * endpoint and mints the admin JWT itself (sv claim = session version).
 * A fake demo-control upstream (node:http on an ephemeral port) stands in
 * for the real service — no Postgres needed.
 */

const test = require('node:test')
const assert = require('node:assert/strict')
const http = require('node:http')

const adminCreds = 'correct-horse-battery-staple'

function startFakeDemoControl () {
  const server = http.createServer((req, res) => {
    let body = ''
    req.on('data', (c) => { body += c })
    req.on('end', () => {
      const url = req.url.split('?')[0]
      const send = (code, obj) => {
        res.writeHead(code, { 'content-type': 'application/json' })
        res.end(JSON.stringify(obj))
      }
      if (url === '/internal/admin/login') {
        let parsed = {}
        try { parsed = JSON.parse(body || '{}') } catch (err) { parsed = {} }
        if (parsed.username === 'admin' && parsed.password === adminCreds) {
          return send(200, { session_version: 1 })
        }
        return send(401, { error: 'Invalid credentials', message: 'Invalid credentials' })
      }
      if (url === '/api/v1/admin/password') return send(200, { ok: true })
      if (url === '/api/v1/failures') return send(200, { items: [] })
      send(404, { error: 'not found' })
    })
  })
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server)))
}

test('admin login branch forwards to demo-control and mints an admin JWT', async (t) => {
  const fake = await startFakeDemoControl()
  t.after(() => new Promise((r) => fake.close(r)))
  process.env.DEMO_CONTROL_API_URL = `http://127.0.0.1:${fake.address().port}`

  const { build } = require('../src/app')
  const app = await build()
  t.after(() => app.close())

  // Happy path: gateway forwards, demo-control accepts, gateway signs the
  // admin JWT with the session version claim.
  const res = await app.inject({ method: 'POST', url: '/api/v1/auth/login', payload: { username: 'admin', password: adminCreds } })
  assert.equal(res.statusCode, 200)
  const body = res.json()
  assert.equal(body.user.role, 'admin')
  assert.equal(body.user.session_version, 1)
  const claims = app.jwt.verify(body.token)
  assert.equal(claims.role, 'admin')
  assert.equal(claims.sub, 'admin')
  assert.equal(claims.sv, 1)

  // Wrong password: demo-control 401 -> gateway 401 (same shape as the
  // customer branch, so the browser cannot enumerate accounts).
  const bad = await app.inject({ method: 'POST', url: '/api/v1/auth/login', payload: { username: 'admin', password: 'wrong-password-1' } })
  assert.equal(bad.statusCode, 401)
})

test('role gate: admin-only demo-control paths reject non-admin roles', async (t) => {
  const fake = await startFakeDemoControl()
  t.after(() => new Promise((r) => fake.close(r)))
  // config is module-level (read at first require) — point it at this test's
  // fake directly rather than via process.env.
  const { build, config } = require('../src/app')
  const saved = config.DEMO_CONTROL_API_URL
  config.DEMO_CONTROL_API_URL = `http://127.0.0.1:${fake.address().port}`
  t.after(() => { config.DEMO_CONTROL_API_URL = saved })
  const app = await build()
  t.after(() => app.close())

  const operatorToken = app.jwt.sign({ sub: 'demo', role: 'operator' }, { expiresIn: '8h' })
  const customerToken = app.jwt.sign({ sub: 'cust-1', role: 'customer' }, { expiresIn: '8h' })
  const adminToken = app.jwt.sign({ sub: 'admin', role: 'admin', sv: 1 }, { expiresIn: '8h' })

  for (const [tok, expected] of [[operatorToken, 403], [customerToken, 403], [adminToken, 200]]) {
    const r = await app.inject({
      method: 'POST', url: '/api/v1/demo-control/admin/password',
      headers: { authorization: `Bearer ${tok}` },
      payload: {},
    })
    assert.equal(r.statusCode, expected, `role gate for status ${expected}`)
  }

  // No token at all on an admin path -> 401 (signature before role).
  const anon = await app.inject({ method: 'POST', url: '/api/v1/demo-control/admin/password', payload: {} })
  assert.equal(anon.statusCode, 401)

  // Regression: the generic demo-control entry still serves operator tokens
  // (requiresAuth only — the admin entry must not shadow it).
  const gen = await app.inject({ method: 'GET', url: '/api/v1/demo-control/failures', headers: { authorization: `Bearer ${operatorToken}` } })
  assert.equal(gen.statusCode, 200)
})

test('admin login returns 502 when demo-control is unreachable', async (t) => {
  const { build, config } = require('../src/app')
  const saved = config.DEMO_CONTROL_API_URL
  config.DEMO_CONTROL_API_URL = 'http://127.0.0.1:1' // nothing listens here
  t.after(() => { config.DEMO_CONTROL_API_URL = saved })
  const app = await build()
  t.after(() => app.close())

  const res = await app.inject({ method: 'POST', url: '/api/v1/auth/login', payload: { username: 'admin', password: adminCreds } })
  assert.equal(res.statusCode, 502)
})
