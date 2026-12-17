'use strict'

/**
 * HTTP-level checks through the real app wiring (build() + inject), with a
 * fake agent client so nothing leaves the process. Guards the class of bug
 * where the service fails to boot or a route is mis-wired. Needs the
 * service's npm deps (fastify) -- skipped where they aren't installed.
 */

const test = require('node:test')
const assert = require('node:assert/strict')

let fastifyAvailable = true
try { require.resolve('fastify') } catch { fastifyAvailable = false }
const skip = !fastifyAvailable && 'fastify not installed (run npm ci)'

const { Catalog } = require('../src/failures/catalog')
const { FailureOrchestrator } = require('../src/failures/orchestrator')
const { FailureCatalogResolver } = require('../src/failures/resolver')
const { DEFAULT_CAPABILITIES } = require('../src/failures/capabilities')
const { fakeClient, fakeTimers, TARGETS, industry } = require('./helpers')

async function app () {
  process.env.LOG_LEVEL = 'silent'
  const { build } = require('../src/app')
  const client = fakeClient()
  const timers = fakeTimers()
  const industryBlock = industry({
    'business-exceptions': {
      name: 'Business Exceptions',
      params: [{ name: 'rate', type: 'number', min: 5, max: 100, default: 30, unit: '%' }],
      steps: [{ actions: [{ type: 'business_exception', rate: '$rate', params: { exceptions: '*' } }] }],
    },
    'llm-latency': { name: 'LLM', steps: [{ actions: [{ type: 'llm_latency', target: 'ai-service' }] }] },
    broken: { name: 'Broken', steps: [{ actions: [{ type: 'latency', target: 'weather-service' }] }] },
  })
  const catalog = new Catalog(industryBlock, { targets: TARGETS, capabilities: DEFAULT_CAPABILITIES })
  const orchestrator = new FailureOrchestrator({ catalog, client, timers, now: timers.now, logger: { info () {}, warn () {}, error () {} } })
  // The failure routes resolve the catalog per request via X-Meridian-Industry;
  // no store is injected here, so every request resolves to the mounted config.
  const resolver = new FailureCatalogResolver({ store: null, targets: TARGETS, capabilities: DEFAULT_CAPABILITIES, mountedIndustry: industryBlock, logger: { info () {}, warn () {}, error () {} } })
  const server = await build({ failures: { catalog, orchestrator, resolver } })
  return { server, client }
}

test('GET /api/v1/failures lists the catalog with availability', { skip }, async () => {
  const { server } = await app()
  const res = await server.inject({ method: 'GET', url: '/api/v1/failures' })
  assert.equal(res.statusCode, 200)
  const items = res.json().items
  assert.deepEqual(items.map((i) => i.id), ['business-exceptions', 'llm-latency', 'broken'])
  assert.equal(items.find((i) => i.id === 'broken').available, false)
  await server.close()
})

test('start -> 201, conflict -> 409, active list, stop, unknown -> 404, bad params -> 422', { skip }, async () => {
  const { server, client } = await app()
  const start = await server.inject({ method: 'POST', url: '/api/v1/failures/business-exceptions/start', payload: { params: { rate: 50 } } })
  assert.equal(start.statusCode, 201)
  assert.equal(client.last('ops-entity-service', 'PUT').body.faults[0].rate, 0.5)

  const again = await server.inject({ method: 'POST', url: '/api/v1/failures/business-exceptions/start', payload: {} })
  assert.equal(again.statusCode, 409)
  assert.deepEqual(again.json().conflicts_with, ['business-exceptions'])

  const active = await server.inject({ method: 'GET', url: '/api/v1/failures/active' })
  assert.equal(active.json().items.length, 1)

  const status = await server.inject({ method: 'GET', url: '/api/v1/status' })
  assert.equal(status.json().active_scenario.id, 'business-exceptions', 'legacy shape kept for the current UI')

  assert.equal((await server.inject({ method: 'DELETE', url: '/api/v1/failures/active/business-exceptions' })).statusCode, 200)
  assert.equal((await server.inject({ method: 'DELETE', url: '/api/v1/failures/active/business-exceptions' })).statusCode, 404)
  assert.equal((await server.inject({ method: 'POST', url: '/api/v1/failures/nope/start', payload: {} })).statusCode, 404)
  assert.equal((await server.inject({ method: 'POST', url: '/api/v1/failures/business-exceptions/start', payload: { params: { rate: 0 } } })).statusCode, 422)
  assert.equal((await server.inject({ method: 'POST', url: '/api/v1/failures/broken/start', payload: {} })).statusCode, 422)
  await server.close()
})

test('legacy /api/v1/scenarios shim drives the same orchestrator', { skip }, async () => {
  const { server, client } = await app()
  const list = await server.inject({ method: 'GET', url: '/api/v1/scenarios' })
  assert.deepEqual(list.json().scenarios.map((s) => s.id), ['business-exceptions', 'llm-latency'], 'unavailable ones hidden')
  assert.deepEqual(list.json().scenarios.find((s) => s.id === 'llm-latency').fixed_targets, ['ai-service'])

  const start = await server.inject({ method: 'POST', url: '/api/v1/scenarios/business-exceptions/start', payload: { rate: 20, clear_mode: 'auto', clear_minutes: 5 } })
  assert.equal(start.statusCode, 200)
  assert.equal(client.last('customer-entity-service', 'PUT').body.faults[0].rate, 0.2)
  assert.equal((await server.inject({ method: 'GET', url: '/api/v1/scenarios/active' })).json().active.id, 'business-exceptions')

  const cc = await server.inject({ method: 'GET', url: '/api/v1/command-center' })
  assert.equal(cc.json().active_failures.length, 1)
  assert.ok(cc.json().faultGates['ops-entity-service'])

  const stop = await server.inject({ method: 'DELETE', url: '/api/v1/scenarios/active' })
  assert.deepEqual(stop.json().cleared, ['business-exceptions'])
  await server.close()
})
