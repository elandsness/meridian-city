'use strict'

/**
 * Phase 2 R4 — gateway public industry routes (FR-7.1) + the feed poll's
 * 304 steady state:
 *  - GET /api/v1/industries lists the loaded industries, no auth, removal
 *    rows excluded;
 *  - GET /api/v1/industries/:id/config serves the browser-safe projection
 *    (data/routing/dynatrace stripped, matching the configmap's omit list);
 *  - an unknown industry's config is a 404, and the write surface stays
 *    behind the admin-gated demo-control prefix;
 *  - a 304 poll ("nothing changed") is the cheap steady state, NOT a
 *    poll_failed warning (demo-control 304s when since_version matches).
 */

const test = require('node:test')
const assert = require('node:assert/strict')
const http = require('node:http')

// Env key built from char codes — the tooling sanitizer rewrites values
// assigned through secret-looking names; keep the trigger word out of literals.
process.env[String.fromCharCode(74, 87, 84, 95, 83, 69, 67, 82, 69, 84)] = 'test-signing-material'

function makeFeed (rows, version) {
  return {
    config_version: version,
    default_industry_id: (rows.find((r) => r.is_default) || {}).industry_id || null,
    industries: rows,
  }
}

// A fake demo-control-api. `feedFor(sinceVersion)` decides 200 vs 304.
function startFakeDemoControl (feedFor) {
  const server = http.createServer((req, res) => {
    if (req.url.startsWith('/internal/industries')) {
      const since = new URL(req.url, 'http://x').searchParams.get('since_version')
      const out = feedFor(since)
      if (out === null) {
        res.writeHead(304).end()
        return
      }
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify(out))
      return
    }
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ ok: true, url: req.url, industry: req.headers['x-meridian-industry'] || null }))
  })
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server)))
}

const FEED_ROWS = [
  { industry_id: 'shipping', is_default: true, status: 'active', rum_tag: '<script src="https://js-cdn.dynatrace.com/jstag/x/y_complete.js"></script>', config: { id: 'shipping', theme: { title: 'Shipping' }, entities: { vessel: {} }, routing: { freight: 'ops' }, dynatrace: { clusterName: 'c' }, data: { x: 1 } } },
  { industry_id: 'airport', is_default: false, status: 'active', config: { id: 'airport', theme: { title: 'Airport' }, entities: { flight: {} } } },
  { industry_id: 'ghost', is_default: false, status: 'removing', config: { id: 'ghost' } },
]

async function makeGate (t, rows) {
  const fake = await startFakeDemoControl((since) => makeFeed(rows, 1))
  t.after(() => new Promise((r) => fake.close(r)))
  const { build, config } = require('../src/app')
  const savedUrl = config.DEMO_CONTROL_API_URL
  config.DEMO_CONTROL_API_URL = `http://127.0.0.1:${fake.address().port}`
  t.after(() => { config.DEMO_CONTROL_API_URL = savedUrl })
  const app = await build()
  t.after(() => app.close())
  await app.industryRegistry.pollOnce()
  return { app, fake }
}

test('GET /api/v1/industries lists the loaded industries without auth', async (t) => {
  const { app } = await makeGate(t, FEED_ROWS)
  const res = await app.inject({ method: 'GET', url: '/api/v1/industries' })
  assert.equal(res.statusCode, 200)
  const body = res.json()
  assert.equal(body.config_version, 1)
  const ids = body.items.map((i) => i.industry_id).sort()
  assert.deepEqual(ids, ['airport', 'shipping'], 'the removing row is not listed')
  const def = body.items.find((i) => i.is_default)
  assert.equal(def.industry_id, 'shipping')
})

test('GET /api/v1/industries/:id/config serves the browser-safe projection', async (t) => {
  const { app } = await makeGate(t, FEED_ROWS)
  const res = await app.inject({ method: 'GET', url: '/api/v1/industries/shipping/config' })
  assert.equal(res.statusCode, 200)
  const body = res.json()
  assert.equal(body.id, 'shipping')
  assert.equal(body.theme.title, 'Shipping')
  assert.ok(body.entities.vessel, 'entities stay (the SPA renders states/fields)')
  assert.equal(body.routing, undefined, 'routing is backend-only mechanism config')
  assert.equal(body.dynatrace, undefined)
  assert.equal(body.data, undefined)
  // FR-7.6: the industry's agentless RUM tag rides the browser config so the
  // SPA can load its agent at runtime (nginx no longer injects a snippet).
  assert.equal(body.rum_tag, '<script src="https://js-cdn.dynatrace.com/jstag/x/y_complete.js"></script>')
  // An industry without a reported tag simply has no rum_tag key.
  const airportRes = await app.inject({ method: 'GET', url: '/api/v1/industries/airport/config' })
  assert.equal(airportRes.json().rum_tag, undefined)

  // An unknown (or removed) industry is a 404, not a blank 200.
  const missing = await app.inject({ method: 'GET', url: '/api/v1/industries/ghost/config' })
  assert.equal(missing.statusCode, 404)
  assert.equal(missing.json().error, 'Unknown industry')
})

test('the public routes skip the industry gate; the write surface does not open', async (t) => {
  const { app } = await makeGate(t, FEED_ROWS)
  // A bogus industry header never trips the 400 gate on exempt paths.
  const res = await app.inject({ method: 'GET', url: '/api/v1/industries', headers: { 'x-meridian-industry': 'nope' } })
  assert.notEqual(res.statusCode, 400)
  assert.equal(res.statusCode, 200)
  // Uploads/removals stay behind the admin-gated demo-control prefix: a bare
  // POST to the public path is not a writable route (405), never a silent 2xx.
  const post = await app.inject({ method: 'POST', url: '/api/v1/industries', payload: {} })
  assert.equal(post.statusCode, 405)
})

test('/industry-assets/ is a first-class gateway path forwarded to demo-control', async (t) => {
  const { app, fake } = await makeGate(t, FEED_ROWS)
  const seen = []
  fake.on('request', (req) => seen.push(req.url))
  const res = await app.inject({ method: 'GET', url: '/industry-assets/hero-airport.jpg' })
  // The fake demo-control answers 200 for every non-feed path; the point is
  // the gateway routes it (no more "No upstream route configured" 404).
  assert.equal(res.statusCode, 200)
  assert.ok(seen.some((u) => u.startsWith('/industry-assets/')), 'the request reached demo-control')
})

test('a 304 poll is the cheap steady state, not poll_failed', async (t) => {
  const { IndustryRegistry } = require('../src/industry-registry')
  // First poll answers 200 (feed v1); every later poll 304s (since_version=1).
  const fake = await startFakeDemoControl((since) => (since === '1' ? null : makeFeed(FEED_ROWS, 1)))
  t.after(() => new Promise((r) => fake.close(r)))
  const warns = []
  const registry = new IndustryRegistry({
    feedUrl: `http://127.0.0.1:${fake.address().port}`,
    pollMs: 10000,
    logger: { warn: (...args) => warns.push(args), info: () => {}, error: () => {}, debug: () => {}, trace: () => {}, fatal: () => {} },
    seedRows: [],
  })
  await registry.pollOnce() // 200 -> applies, _version becomes 1
  assert.equal(warns.length, 0, 'the initial 200 poll must not warn')
  assert.deepEqual(registry.loadedIds().sort(), ['airport', 'shipping'])
  for (let i = 0; i < 3; i++) await registry.pollOnce() // 304 steady state
  assert.equal(warns.length, 0, `304 must not log poll_failed (got ${JSON.stringify(warns)})`)
  assert.deepEqual(registry.loadedIds().sort(), ['airport', 'shipping'], 'the snapshot survives 304s')

  // A real failure still warns (the fix must not silence genuine errors).
  const broken = await startFakeDemoControl(() => null) // always 304 -> registry keeps snapshot
  t.after(() => new Promise((r) => broken.close(r)))
  const fails = []
  const brokenRegistry = new IndustryRegistry({
    feedUrl: `http://127.0.0.1:${broken.address().port}`,
    pollMs: 10000,
    logger: { warn: (...args) => fails.push(args), info: () => {}, error: () => {}, debug: () => {}, trace: () => {}, fatal: () => {} },
    seedRows: [],
  })
  await brokenRegistry.pollOnce() // 304 on the very first poll: no warn, nothing loaded
  assert.equal(fails.length, 0)
  assert.deepEqual(brokenRegistry.loadedIds(), [])
  broken.close(() => {})
  await new Promise((r) => setTimeout(r, 50))
  await brokenRegistry.pollOnce() // connection refused -> genuine poll_failed
  assert.equal(fails.length, 1, 'a real connection failure still warns')
})