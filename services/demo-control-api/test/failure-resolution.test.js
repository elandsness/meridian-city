'use strict'

/**
 * Per-industry failure catalog resolution (phase 3, scope 2).
 *
 * The failure catalog belongs to each industry config; which catalog answers a
 * request is decided by X-Meridian-Industry (gateway-validated at the edge;
 * the resolver is defensive for direct callers). The orchestrator's active
 * tracking is keyed by (industry, failure id) so each industry's view lists
 * and stops its own actives. Conflict detection is industry-scoped too (user
 * ruling 2026-12-17): another industry's actives -- including entries whose
 * industry has since been removed -- never 409 this start. Fault APPLICATION
 * stays global -- the fault contract (route/method/entity_type) has no
 * industry dimension.
 */

const test = require('node:test')
const assert = require('node:assert/strict')

const { Catalog } = require('../src/failures/catalog')
const { FailureOrchestrator } = require('../src/failures/orchestrator')
const { FailureCatalogResolver } = require('../src/failures/resolver')
const { DEFAULT_CAPABILITIES } = require('../src/failures/capabilities')
const { fakeClient, fakeTimers, TARGETS, industry } = require('./helpers')

const silent = { info () {}, warn () {}, error () {} }

// 'shared' exists in BOTH industry catalogs with different targets (city:
// business_exception, airport: llm_latency) -- the namespaced active tracking
// must keep them apart, and conflict detection must not conflate them.
// 'twin' has the same shape in both industries -- industry-scoped conflict
// detection (ruling 2026-12-17) lets them run in their own industries and
// 409s only within one.
const CITY_DEFS = {
  shared: { name: 'Shared (city)', steps: [{ actions: [{ type: 'business_exception', target: 'ops-entity-service', rate: 0.1, params: { exceptions: '*' } }] }] },
  'city-only': { name: 'City Only', steps: [{ actions: [{ type: 'db_error', target: 'ops-entity-service' }] }] },
  twin: { name: 'Twin', steps: [{ actions: [{ type: 'business_exception', target: 'ops-entity-service', rate: 0.5, params: { exceptions: '*' } }] }] },
}
const AIRPORT_DEFS = {
  shared: { name: 'Shared (airport)', steps: [{ actions: [{ type: 'llm_latency', target: 'ai-service' }] }] },
  'airport-only': { name: 'Airport Only', steps: [{ actions: [{ type: 'llm_latency', target: 'ai-service' }] }] },
  twin: { name: 'Twin', steps: [{ actions: [{ type: 'business_exception', target: 'ops-entity-service', rate: 0.5, params: { exceptions: '*' } }] }] },
}

function block (id, defs) {
  // industry() supplies the entities/iot sections the failure defs rely on
  // (business_exception auto-routing needs declared exceptions).
  return { ...industry(defs), id }
}

/** Minimal stand-in for the IndustryStore feed (rows + version counter). */
function fakeStore (rows) {
  const state = { version: 1, rows: rows.map((r) => ({ ...r })) }
  return {
    state,
    async feed () {
      return {
        config_version: state.version,
        default_industry_id: state.rows.find((r) => r.is_default)?.industry_id ?? null,
        industries: state.rows.map((r) => ({ industry_id: r.industry_id, is_default: r.is_default, status: r.status, config: r.config })),
      }
    },
  }
}

function cityRow (status = 'active') {
  return { industry_id: 'city', is_default: true, status, config: block('city', CITY_DEFS) }
}
function airportRow (status = 'active') {
  return { industry_id: 'airport', is_default: false, status, config: block('airport', AIRPORT_DEFS) }
}

function makeResolver (store) {
  return new FailureCatalogResolver({ store, targets: TARGETS, capabilities: DEFAULT_CAPABILITIES, mountedIndustry: {}, logger: silent })
}

function makeOrchestrator (catalog) {
  const timers = fakeTimers()
  const orch = new FailureOrchestrator({ catalog, client: fakeClient(), timers, now: timers.now, logger: silent })
  return { orch, timers }
}

// ---------------------------------------------------------------------------
// Resolver: identity + caching
// ---------------------------------------------------------------------------

test('resolver: the header picks that industry\'s catalog', async () => {
  const resolver = makeResolver(fakeStore([cityRow(), airportRow()]))
  const city = await resolver.resolve('city')
  const airport = await resolver.resolve('airport')
  assert.equal(city.industryId, 'city')
  assert.deepEqual(city.catalog.list().map((f) => f.id).sort(), ['city-only', 'shared', 'twin'])
  assert.equal(airport.industryId, 'airport')
  assert.deepEqual(airport.catalog.list().map((f) => f.id).sort(), ['airport-only', 'shared', 'twin'])
})

test('resolver: missing, unknown and removal-staged headers fall back to the default', async () => {
  const resolver = makeResolver(fakeStore([cityRow(), airportRow('removing')]))
  assert.equal((await resolver.resolve()).industryId, 'city')
  assert.equal((await resolver.resolve(undefined)).industryId, 'city')
  assert.equal((await resolver.resolve('  ')).industryId, 'city')
  assert.equal((await resolver.resolve('nope')).industryId, 'city')
  // airport is removal-staged -> not a valid identity, even when named.
  assert.equal((await resolver.resolve('airport')).industryId, 'city')
})

test('resolver: an empty store falls back to the mounted config', async () => {
  const resolver = makeResolver(fakeStore([]))
  const out = await resolver.resolve('city')
  assert.equal(out.industryId, null)
  assert.deepEqual(out.catalog.list(), [])
})

test('resolver: a feed failure falls back to the mounted config', async () => {
  const resolver = new FailureCatalogResolver({
    store: { async feed () { throw new Error('connection refused') } },
    targets: TARGETS, capabilities: DEFAULT_CAPABILITIES, mountedIndustry: { id: 'mounted', failures: { catalog: CITY_DEFS } },
    logger: silent,
  })
  const out = await resolver.resolve('airport')
  assert.equal(out.industryId, 'mounted')
  assert.deepEqual(out.catalog.list().map((f) => f.id).sort(), ['city-only', 'shared', 'twin'])
})

test('resolver: replacing a config (version bump) rebuilds that catalog', async () => {
  const store = fakeStore([cityRow(), airportRow()])
  const resolver = makeResolver(store)
  const first = await resolver.resolve('airport')
  assert.equal(first.catalog, (await resolver.resolve('airport')).catalog, 'same version -> cached instance')

  store.state.version = 2
  store.state.rows = [cityRow(), { ...airportRow(), config: block('airport', { 'airport-only': AIRPORT_DEFS['airport-only'], 'shared': AIRPORT_DEFS.shared }) }]
  const second = await resolver.resolve('airport')
  assert.notEqual(second.catalog, first.catalog, 'version bump -> rebuilt')
  assert.deepEqual(second.catalog.list().map((f) => f.id).sort(), ['airport-only', 'shared'])
})

// ---------------------------------------------------------------------------
// Orchestrator: (industry, id) namespaced active tracking
// ---------------------------------------------------------------------------

test('orchestrator: the same failure id in two industries is tracked independently', async () => {
  const cityCatalog = new Catalog(block('city', CITY_DEFS), { targets: TARGETS, capabilities: DEFAULT_CAPABILITIES })
  const airportCatalog = new Catalog(block('airport', AIRPORT_DEFS), { targets: TARGETS, capabilities: DEFAULT_CAPABILITIES })
  const { orch } = makeOrchestrator(cityCatalog)

  await orch.start('shared', {}, { industryId: 'city', catalog: cityCatalog })
  await orch.start('shared', {}, { industryId: 'airport', catalog: airportCatalog })

  assert.equal(orch.listActive({ industryId: 'city' }).length, 1)
  assert.equal(orch.listActive({ industryId: 'airport' }).length, 1)
  assert.equal(orch.listActive().length, 2, 'unfiltered view sees both')

  // Stopping is industry-scoped: city's tab cannot stop airport's failure.
  await orch.stop('shared', { industryId: 'city' })
  assert.equal(orch.listActive({ industryId: 'city' }).length, 0)
  assert.equal(orch.listActive({ industryId: 'airport' }).length, 1)
  await orch.stop('shared', { industryId: 'airport' })
  assert.equal(orch.listActive().length, 0)
  await assert.rejects(() => orch.stop('shared', { industryId: 'city' }), /not active/)
})

test('orchestrator: conflicts are industry-scoped -- twin runs in both industries, 409s only within one (ruling 2026-12-17)', async () => {
  const cityCatalog = new Catalog(block('city', CITY_DEFS), { targets: TARGETS, capabilities: DEFAULT_CAPABILITIES })
  const airportCatalog = new Catalog(block('airport', AIRPORT_DEFS), { targets: TARGETS, capabilities: DEFAULT_CAPABILITIES })
  const { orch } = makeOrchestrator(cityCatalog)

  // The same shape in two industries no longer conflicts: each industry's
  // admin owns that industry's failure set, and a removed industry's entries
  // can never 409 another industry's starts.
  await orch.start('twin', {}, { industryId: 'city', catalog: cityCatalog })
  await orch.start('twin', {}, { industryId: 'airport', catalog: airportCatalog })
  assert.equal(orch.listActive({ industryId: 'city' }).length, 1)
  assert.equal(orch.listActive({ industryId: 'airport' }).length, 1)

  // Within one industry the duplicate still 409s.
  await assert.rejects(
    () => orch.start('twin', {}, { industryId: 'city', catalog: cityCatalog }),
    (err) => err.statusCode === 409 && err.details.conflicts_with.includes('twin'),
  )
})

test('orchestrator: legacy no-ctx calls keep the single-industry key space', async () => {
  const cityCatalog = new Catalog(block('city', CITY_DEFS), { targets: TARGETS, capabilities: DEFAULT_CAPABILITIES })
  const { orch } = makeOrchestrator(cityCatalog)

  await orch.start('shared', {})
  assert.equal(orch.listActive().length, 1)
  // The '' key space is distinct from any named industry's.
  assert.equal(orch.listActive({ industryId: 'city' }).length, 0)
  await orch.stop('shared')
  assert.equal(orch.listActive().length, 0)
})

test('orchestrator: reset-all is industry-scoped when a context is given', async () => {
  const cityCatalog = new Catalog(block('city', CITY_DEFS), { targets: TARGETS, capabilities: DEFAULT_CAPABILITIES })
  const airportCatalog = new Catalog(block('airport', AIRPORT_DEFS), { targets: TARGETS, capabilities: DEFAULT_CAPABILITIES })
  const { orch } = makeOrchestrator(cityCatalog)

  // 'shared' is business_exception in city's catalog and llm_latency in
  // airport's -- different targets, so they coexist (conflicts are global).
  await orch.start('shared', {}, { industryId: 'city', catalog: cityCatalog })
  await orch.start('shared', {}, { industryId: 'airport', catalog: airportCatalog })

  const res = await orch.resetAll({ industryId: 'city' })
  assert.deepEqual(res.stopped, ['shared'])
  assert.equal(orch.listActive({ industryId: 'city' }).length, 0)
  assert.equal(orch.listActive({ industryId: 'airport' }).length, 1, 'the other industry survives')

  // Legacy global reset still stops everything.
  const all = await orch.resetAll()
  assert.deepEqual(all.stopped.sort(), ['shared'])
  assert.equal(orch.listActive().length, 0)
})

// ---------------------------------------------------------------------------
// Routes: end-to-end through build() + inject
// ---------------------------------------------------------------------------

async function routesApp () {
  process.env.LOG_LEVEL = 'silent'
  const { build } = require('../src/app')
  const client = fakeClient()
  const timers = fakeTimers()
  const store = fakeStore([cityRow(), airportRow()])
  const resolver = makeResolver(store)
  const orchestrator = new FailureOrchestrator({
    catalog: resolver.mountedCatalog(),
    client,
    timers,
    now: timers.now,
    logger: silent,
  })
  const server = await build({ failures: { resolver, orchestrator, catalog: resolver.mountedCatalog() } })
  return { server, client }
}

const header = (industry) => ({ 'x-meridian-industry': industry })

test('routes: GET /failures resolves the catalog per header', async (t) => {
  const { server } = await routesApp()
  t.after(() => server.close())

  const city = await server.inject({ method: 'GET', url: '/api/v1/failures', headers: header('city') })
  assert.equal(city.statusCode, 200)
  assert.deepEqual(city.json().items.map((f) => f.id).sort(), ['city-only', 'shared', 'twin'])

  const airport = await server.inject({ method: 'GET', url: '/api/v1/failures', headers: header('airport') })
  assert.deepEqual(airport.json().items.map((f) => f.id).sort(), ['airport-only', 'shared', 'twin'])

  // No header -> the default industry (city).
  const anon = await server.inject({ method: 'GET', url: '/api/v1/failures' })
  assert.deepEqual(anon.json().items.map((f) => f.id).sort(), ['city-only', 'shared', 'twin'])
})

test('routes: start validates against the requesting industry\'s catalog', async (t) => {
  const { server } = await routesApp()
  t.after(() => server.close())

  // 'city-only' is not in the airport catalog -> 404 there, 201 for city.
  const wrong = await server.inject({ method: 'POST', url: '/api/v1/failures/city-only/start', headers: header('airport'), payload: {} })
  assert.equal(wrong.statusCode, 404)
  const right = await server.inject({ method: 'POST', url: '/api/v1/failures/city-only/start', headers: header('city'), payload: {} })
  assert.equal(right.statusCode, 201)

  // The mirror case.
  const mirror = await server.inject({ method: 'POST', url: '/api/v1/failures/airport-only/start', headers: header('city'), payload: {} })
  assert.equal(mirror.statusCode, 404)
})

test('routes: active listing and stop are industry-scoped', async (t) => {
  const { server } = await routesApp()
  t.after(() => server.close())

  const started = await server.inject({ method: 'POST', url: '/api/v1/failures/shared/start', headers: header('city'), payload: {} })
  assert.equal(started.statusCode, 201)

  const cityView = await server.inject({ method: 'GET', url: '/api/v1/failures/active', headers: header('city') })
  assert.deepEqual(cityView.json().items.map((f) => f.id), ['shared'])
  const airportView = await server.inject({ method: 'GET', url: '/api/v1/failures/active', headers: header('airport') })
  assert.deepEqual(airportView.json().items, [], 'airport does not see city\'s active failure')

  // Airport cannot stop city's failure; city can.
  const wrongStop = await server.inject({ method: 'DELETE', url: '/api/v1/failures/active/shared', headers: header('airport') })
  assert.equal(wrongStop.statusCode, 404)
  const rightStop = await server.inject({ method: 'DELETE', url: '/api/v1/failures/active/shared', headers: header('city') })
  assert.equal(rightStop.statusCode, 200)
})

test('routes: the legacy scenarios shim resolves per header too', async (t) => {
  const { server } = await routesApp()
  t.after(() => server.close())

  const city = await server.inject({ method: 'GET', url: '/api/v1/scenarios', headers: header('city') })
  assert.deepEqual(city.json().scenarios.map((s) => s.id).sort(), ['city-only', 'shared', 'twin'])
  const airport = await server.inject({ method: 'GET', url: '/api/v1/scenarios', headers: header('airport') })
  assert.deepEqual(airport.json().scenarios.map((s) => s.id).sort(), ['airport-only', 'shared', 'twin'])

  const start = await server.inject({ method: 'POST', url: '/api/v1/scenarios/shared/start', headers: header('airport'), payload: {} })
  assert.equal(start.statusCode, 200)
  const active = await server.inject({ method: 'GET', url: '/api/v1/scenarios/active', headers: header('airport') })
  assert.equal(active.json().active.id, 'shared')
  const cityActive = await server.inject({ method: 'GET', url: '/api/v1/scenarios/active', headers: header('city') })
  assert.equal(cityActive.json().active, null, 'city sees no active scenario')
})
