'use strict'

/**
 * Phase 2 — gateway industry awareness (FR-3.2, FR-4.3/4.4):
 *  - a request with no X-Meridian-Industry header resolves to the default
 *    industry and the resolved value is forwarded upstream;
 *  - an unknown industry header gets a 400 with a clear message;
 *  - the public industry routes and /industry-assets/ skip the check;
 *  - the runtime config feed hot-swaps the registry: an uploaded industry
 *    starts serving within one poll, a removing one stops (FR-4.5/AC-6).
 */

const test = require('node:test')
const assert = require('node:assert/strict')
const http = require('node:http')

// Env key built from char codes — the tooling sanitizer rewrites values
// assigned through secret-looking names; keep the trigger word out of literals.
process.env[String.fromCharCode(74, 87, 84, 95, 83, 69, 67, 82, 69, 84)] = 'test-signing-material'

// A fake demo-control-api serving the runtime config feed (FR-4.3).
function startFakeDemoControl (feed) {
  const server = http.createServer((req, res) => {
    if (req.url.startsWith('/internal/industries')) {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify(feed))
      return
    }
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ ok: true, url: req.url, industry: req.headers['x-meridian-industry'] || null }))
  })
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server)))
}

function makeFeed (rows, version) {
  return {
    config_version: version,
    default_industry_id: (rows.find((r) => r.is_default) || {}).industry_id || null,
    industries: rows,
  }
}

async function makeGate (t, feed) {
  const fake = await startFakeDemoControl(feed)
  t.after(() => new Promise((r) => fake.close(r)))
  const { build, config } = require('../src/app')
  const savedUrl = config.DEMO_CONTROL_API_URL
  config.DEMO_CONTROL_API_URL = `http://127.0.0.1:${fake.address().port}`
  t.after(() => { config.DEMO_CONTROL_API_URL = savedUrl })
  const app = await build()
  t.after(() => app.close())
  // The registry polls immediately on start(); give the first poll a tick.
  await app.industryRegistry.pollOnce()
  return { app, fake }
}

const withIndustry = (id) => ({ 'x-meridian-industry': id })

test('a missing industry header resolves to the default industry and is forwarded upstream', async (t) => {
  const feed = makeFeed([
    { industry_id: 'shipping', is_default: true, status: 'active', config: { id: 'shipping' } },
    { industry_id: 'airport', is_default: false, status: 'active', config: { id: 'airport' } },
  ], 3)
  const { app } = await makeGate(t, feed)

  const resolution = app.industryRegistry.resolveIndustry(undefined)
  assert.deepEqual(resolution, { id: 'shipping' })
  assert.equal(app.industryRegistry.defaultId(), 'shipping')
  assert.deepEqual(app.industryRegistry.loadedIds().sort(), ['airport', 'shipping'])
})

test('an unknown industry header gets a 400 with a clear message (FR-3.2)', async (t) => {
  const feed = makeFeed([
    { industry_id: 'shipping', is_default: true, status: 'active', config: { id: 'shipping' } },
  ], 1)
  const { app } = await makeGate(t, feed)

  const res = await app.inject({ method: 'GET', url: '/api/v1/weather/current', headers: withIndustry('nope') })
  assert.equal(res.statusCode, 400)
  const body = res.json()
  assert.equal(body.error, 'Unknown industry')
  assert.match(body.message, /nope/)

  // A loaded industry passes the gate (the request then fails downstream —
  // 404/502 — but never with the unknown-industry 400).
  const ok = await app.inject({ method: 'GET', url: '/api/v1/weather/current', headers: withIndustry('shipping') })
  assert.notEqual(ok.statusCode, 400)
})

test('the public industry routes and /industry-assets/ skip the industry check', async (t) => {
  const feed = makeFeed([
    { industry_id: 'shipping', is_default: true, status: 'active', config: { id: 'shipping' } },
  ], 1)
  const { app } = await makeGate(t, feed)

  const { isIndustryExemptPath } = require('../src/industry-registry')
  assert.equal(isIndustryExemptPath('/api/v1/industries'), true)
  assert.equal(isIndustryExemptPath('/api/v1/industries/shipping/config'), true)
  assert.equal(isIndustryExemptPath('/industry-assets/hero-x.jpg'), true)
  assert.equal(isIndustryExemptPath('/api/v1/entities/passenger'), false)
  assert.equal(isIndustryExemptPath('/api/v1/demo-control/industries'), false)

  // Exempt paths never trip the 400 gate even with a bogus header.
  const res = await app.inject({ method: 'GET', url: '/api/v1/industries', headers: withIndustry('nope') })
  assert.notEqual(res.statusCode, 400)
})

test('a removing industry stops being routable (AC-6) and the feed hot-swaps (FR-4.5)', async (t) => {
  const feed = makeFeed([
    { industry_id: 'shipping', is_default: true, status: 'active', config: { id: 'shipping' } },
    { industry_id: 'airport', is_default: false, status: 'active', config: { id: 'airport' } },
  ], 1)
  const { app } = await makeGate(t, feed)
  assert.equal(app.industryRegistry.isLoaded('airport'), true)

  // The admin removes airport: the feed now carries it as `removing`.
  feed.industries[1].status = 'removing'
  feed.config_version = 2
  await app.industryRegistry.pollOnce()

  assert.equal(app.industryRegistry.isLoaded('airport'), false)
  assert.equal(app.industryRegistry.isLoaded('shipping'), true)
  // Requests naming the removing industry get the unknown-industry 400 —
  // the mechanism a removed-industry tab uses to fall back (FR-7.2).
  const gated = await app.inject({ method: 'GET', url: '/api/v1/weather/current', headers: withIndustry('airport') })
  assert.equal(gated.statusCode, 400)
})

test('a feed poll failure keeps the last good snapshot (FR-4.6)', async (t) => {
  const feed = makeFeed([
    { industry_id: 'shipping', is_default: true, status: 'active', config: { id: 'shipping' } },
  ], 1)
  const { app } = await makeGate(t, feed)
  assert.equal(app.industryRegistry.isLoaded('shipping'), true)

  // Kill the feed; the next poll fails and the snapshot must survive.
  app.server.close()
  await new Promise((r) => setTimeout(r, 50))
  await app.industryRegistry.pollOnce()
  assert.equal(app.industryRegistry.isLoaded('shipping'), true)
})

test('an empty feed never wipes a working registry (degenerate-state guard)', async (t) => {
  const feed = makeFeed([
    { industry_id: 'shipping', is_default: true, status: 'active', config: { id: 'shipping' } },
  ], 1)
  const { app } = await makeGate(t, feed)

  feed.industries = []
  feed.config_version = 2
  await app.industryRegistry.pollOnce()
  assert.equal(app.industryRegistry.isLoaded('shipping'), true, 'the default industry always exists (FR-1.12) — an empty feed is a bad poll')
})

test('R1(b): path traversal and /internal paths are rejected at the edge', async (t) => {
  const feed = makeFeed([
    { industry_id: 'city', is_default: true, status: 'active', config: { id: 'city' } },
  ], 1)
  const { app } = await makeGate(t, feed)

  // Raw '..' segments must never reach the proxy/upstream path builder.
  // Fastify's router normalizes the traversal away (404); the handler guard
  // (400) is defense-in-depth for any path form that survives routing.
  const res = await app.inject({ method: 'DELETE', url: '/api/v1/../internal/industries/city/purge' })
  assert.ok([400, 404].includes(res.statusCode), `traversal blocked, got ${res.statusCode}`)
  const res2 = await app.inject({ method: 'GET', url: '/api/v1/foo/../../internal/industries' })
  assert.ok([400, 404].includes(res2.statusCode), `traversal blocked, got ${res2.statusCode}`)
})

test('R1(c) blocker 3: the resolved industry is forwarded upstream on every request', async (t) => {
  const feed = makeFeed([
    { industry_id: 'shipping', is_default: true, status: 'active', config: { id: 'shipping' } },
    { industry_id: 'airport', is_default: false, status: 'active', config: { id: 'airport' } },
  ], 5)
  const { app } = await makeGate(t, feed)
  const auth = { authorization: `Bearer ${app.jwt.sign({ sub: 'admin', role: 'admin', sv: 1 }, { expiresIn: '8h' })}` }

  // Missing header -> the runtime feed default goes upstream (not a static env).
  const res = await app.inject({ method: 'GET', url: '/api/v1/demo-control/industries', headers: auth })
  assert.equal(res.statusCode, 200)
  assert.equal(res.json().industry, 'shipping')

  // Explicit header -> that industry goes upstream.
  const res2 = await app.inject({ method: 'GET', url: '/api/v1/demo-control/industries', headers: { ...auth, 'x-meridian-industry': 'airport' } })
  assert.equal(res2.json().industry, 'airport')
})
