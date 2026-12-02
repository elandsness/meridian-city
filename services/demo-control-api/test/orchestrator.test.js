'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')

const { Catalog } = require('../src/failures/catalog')
const { FailureOrchestrator } = require('../src/failures/orchestrator')
const { DEFAULT_CAPABILITIES } = require('../src/failures/capabilities')
const { fakeClient, fakeTimers, TARGETS, industry } = require('./helpers')

const silent = { info () {}, warn () {}, error () {} }

const CATALOG = {
  'business-exceptions': {
    name: 'Business Exceptions',
    params: [{ name: 'rate', type: 'number', min: 5, max: 100, default: 30, unit: '%' }],
    steps: [{ at: 0, actions: [{ type: 'business_exception', rate: '$rate', params: { exceptions: '*' } }] }],
  },
  'baggage-outage': {
    name: 'Baggage System Outage',
    params: [{ name: 'rate', type: 'number', min: 5, max: 100, default: 20, unit: '%' }],
    clear: { mode: 'auto', minutes: 10, min: 1, max: 60 },
    steps: [
      { at: 0, actions: [{ type: 'db_error', target: 'ops-entity-service', rate: 0.5, match: { entity_type: 'luggage' } }] },
      { at: 90, actions: [{ type: 'business_exception', rate: '$rate', params: { exceptions: ['lost-bag'] } }] },
    ],
  },
  'ops-slowdown': {
    name: 'Ops slowdown',
    steps: [{ actions: [{ type: 'latency', target: 'ops-entity-service', params: { delay_ms: 2000 } }] }],
  },
  'ops-slowdown-2': {
    name: 'Same slowdown again',
    steps: [{ actions: [{ type: 'latency', target: 'ops-entity-service', params: { delay_ms: 500 } }] }],
  },
  'two-stage': {
    name: 'Two stage',
    steps: [
      { at: 0, actions: [{ type: 'latency', target: 'ai-service' }] },
      { at: 60, actions: [{ type: 'db_error', target: 'analytics-service' }] },
    ],
  },
  'llm-latency': {
    name: 'LLM latency',
    steps: [{ actions: [{ type: 'llm_latency', target: 'ai-service', params: { delay_ms: 10000 } }] }],
  },
}

function setup (clientOpts) {
  const client = fakeClient(clientOpts)
  const timers = fakeTimers()
  const catalog = new Catalog(industry(CATALOG), { targets: TARGETS, capabilities: DEFAULT_CAPABILITIES })
  const orch = new FailureOrchestrator({ catalog, client, timers, now: timers.now, logger: silent, leaseSeconds: 60 })
  return { client, timers, orch }
}

test('start pushes the full desired set with a lease to each target, immediately', async () => {
  const { client, orch } = setup()
  const active = await orch.start('business-exceptions', { params: { rate: 40 } })

  const ops = client.last('ops-entity-service', 'PUT')
  const cust = client.last('customer-entity-service', 'PUT')
  assert.equal(ops.body.lease_seconds, 60)
  assert.equal(ops.body.faults.length, 1)
  const spec = ops.body.faults[0]
  assert.deepEqual(Object.keys(spec).sort(), ['failure_id', 'id', 'match', 'params', 'rate', 'type'])
  assert.equal(spec.type, 'business_exception')
  assert.equal(spec.rate, 0.4)
  assert.equal(spec.params.exceptions, '*')
  assert.ok(cust, 'customer-entity-service also got the wildcard')
  assert.equal(client.calls.filter((c) => c.target === 'ai-service').length, 0, 'untouched targets are not called')

  assert.equal(active.id, 'business-exceptions')
  assert.equal(active.current_step, 1)
  assert.equal(active.total_steps, 1)
  assert.equal(active.expires_at, null, 'manual clear by default')
  assert.deepEqual(active.targets.map((t) => t.status), ['applied', 'applied'])
})

test('staged steps fire on schedule; auto-clear stops the failure and clears its targets', async () => {
  const { client, timers, orch } = setup()
  const active = await orch.start('baggage-outage', {})
  assert.equal(active.current_step, 1)
  assert.ok(active.expires_at)
  assert.equal(client.last('ops-entity-service', 'PUT').body.faults.map((f) => f.type).join(), 'db_error')

  await timers.advance(89_000)
  assert.equal(orch.listActive()[0].current_step, 1)
  await timers.advance(1_000)
  const faults = client.last('ops-entity-service', 'PUT').body.faults
  assert.deepEqual(faults.map((f) => f.type).sort(), ['business_exception', 'db_error'])
  assert.equal(faults.find((f) => f.type === 'business_exception').rate, 0.2)
  assert.equal(orch.listActive()[0].current_step, 2)

  await timers.advance(10 * 60_000)
  assert.equal(orch.listActive().length, 0)
  assert.ok(client.last('ops-entity-service', 'DELETE'), 'emptied target is cleared')
})

test('clear_mode/clear_minutes from the request override the catalog default (clamped)', async () => {
  const { orch } = setup()
  const a = await orch.start('llm-latency', { clear_mode: 'auto', clear_minutes: 9999 })
  assert.equal(a.clear_mode, 'auto')
  assert.equal(a.clear_minutes, 60)
})

test('conflicting starts are rejected with 409; non-overlapping failures run together', async () => {
  const { orch } = setup()
  await orch.start('ops-slowdown')
  await assert.rejects(orch.start('ops-slowdown-2'), (e) => e.statusCode === 409 && e.details.conflicts_with[0] === 'ops-slowdown')
  await assert.rejects(orch.start('ops-slowdown'), (e) => e.statusCode === 409)
  await orch.start('baggage-outage') // db_error + exceptions on ops: no overlap with latency
  // A not-yet-fired step still counts: business "*" overlaps baggage's step-1 'lost-bag'.
  await assert.rejects(orch.start('business-exceptions'), (e) => e.statusCode === 409 && e.details.conflicts_with.includes('baggage-outage'))
  assert.deepEqual(orch.listActive().map((f) => f.id).sort(), ['baggage-outage', 'ops-slowdown'])
})

test('stopping one failure re-pushes the remaining set; the last one out sends DELETE', async () => {
  const { client, orch } = setup()
  await orch.start('ops-slowdown')
  await orch.start('baggage-outage')
  assert.equal(client.last('ops-entity-service', 'PUT').body.faults.length, 2)

  client.reset()
  await orch.stop('ops-slowdown')
  const put = client.last('ops-entity-service', 'PUT')
  assert.deepEqual(put.body.faults.map((f) => f.type), ['db_error'])
  assert.equal(client.last('ops-entity-service', 'DELETE'), undefined)

  await orch.stop('baggage-outage')
  assert.ok(client.last('ops-entity-service', 'DELETE'))
  await assert.rejects(orch.stop('baggage-outage'), (e) => e.statusCode === 404)
})

test('reconcile re-pushes only targets with active faults and never polls idle ones', async () => {
  const { client, orch } = setup()
  await orch.reconcile()
  assert.equal(client.calls.length, 0, 'nothing active -> no traffic at all')

  await orch.start('llm-latency')
  client.reset()
  await orch.reconcile()
  assert.deepEqual(client.calls.map((c) => `${c.method} ${c.target}`), ['PUT ai-service'])
  assert.equal(client.calls[0].body.faults[0].type, 'llm_latency')
})

test('a failed clear is retried by the next reconcile', async () => {
  const { client, orch } = setup()
  await orch.start('llm-latency')
  client.unreachable.add('ai-service')
  await orch.stop('llm-latency')
  client.unreachable.delete('ai-service')
  client.reset()
  await orch.reconcile()
  assert.deepEqual(client.calls.map((c) => `${c.method} ${c.target}`), ['DELETE ai-service'])
  client.reset()
  await orch.reconcile()
  assert.equal(client.calls.length, 0)
})

test('every step-0 target unreachable -> 502 and the failure is not left active', async () => {
  const { orch } = setup({ unreachable: ['ai-service'] })
  await assert.rejects(orch.start('llm-latency'), (e) => e.statusCode === 502)
  assert.equal(orch.listActive().length, 0)
})

test('partial reachability is a success with per-target status; rejected specs are reported', async () => {
  const { orch } = setup({ unreachable: ['customer-entity-service'], reject: { 'ops-entity-service': ['business_exception'] } })
  const a = await orch.start('business-exceptions')
  const byService = Object.fromEntries(a.targets.map((t) => [t.service, t]))
  assert.equal(byService['customer-entity-service'].status, 'unreachable')
  assert.equal(byService['ops-entity-service'].status, 'rejected')
  assert.match(byService['ops-entity-service'].reason, /Unsupported/)
})

test('not-yet-fired steps report their targets as pending', async () => {
  const { client, timers, orch } = setup()
  await orch.start('two-stage')
  const status = () => Object.fromEntries(orch.listActive()[0].targets.map((t) => [t.service, t.status]))
  assert.deepEqual(status(), { 'ai-service': 'applied', 'analytics-service': 'pending' })
  assert.equal(client.last('analytics-service'), undefined, 'nothing pushed before the step fires')
  await timers.advance(60_000)
  assert.deepEqual(status(), { 'ai-service': 'applied', 'analytics-service': 'applied' })
})

test('resetAll stops everything and DELETEs every known target', async () => {
  const { client, timers, orch } = setup()
  await orch.start('baggage-outage')
  await orch.start('llm-latency')
  client.reset()
  const res = await orch.resetAll()
  assert.deepEqual(res.stopped.sort(), ['baggage-outage', 'llm-latency'])
  assert.deepEqual(client.calls.filter((c) => c.method === 'DELETE').map((c) => c.target).sort(), Object.keys(TARGETS).sort())
  assert.equal(orch.listActive().length, 0)
  assert.equal(timers.pendingCount(), 0, 'staging/auto-clear timers cancelled')
})

test('unknown failure -> 404; invalid params -> 422 (nothing pushed)', async () => {
  const { client, orch } = setup()
  await assert.rejects(orch.start('nope'), (e) => e.statusCode === 404)
  await assert.rejects(orch.start('business-exceptions', { params: { rate: 1000 } }), (e) => e.statusCode === 422)
  assert.equal(client.calls.length, 0)
})

test('the reconcile loop runs on the configured interval and can be stopped', async () => {
  const { orch } = setup()
  orch.startReconcileLoop()
  assert.ok(orch.reconcileHandle)
  orch.shutdown()
  assert.equal(orch.reconcileHandle, null)
})

test('inspectTargets keys by target name even when the agent reports a different service name', async () => {
  const { client, orch } = setup()
  client.get = async () => ({ ok: true, statusCode: 200, data: { service: 'ai-service-98zv', capabilities: ['latency'] } })
  const items = await orch.inspectTargets()
  const ai = items.find((t) => t.service === 'ai-service')
  assert.ok(ai, 'listed under its target name')
  assert.equal(ai.service_reported, 'ai-service-98zv')
})
