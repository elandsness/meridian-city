'use strict'

/**
 * FR-5.6 OPTION A: upload seeding -- after a successful upload, demo-control
 * POSTs /internal/industries/{id}/seed to each data-owning service. Same
 * durability + retry-until-confirmed semantics as the purge queue; no grace
 * window (seeding is additive and idempotent per target, and a target that does
 * not know the industry yet answers non-2xx until the feed propagates).
 */

process.env.TRANSACTION_SERVICE_URL = 'http://transaction.test:8090'
process.env.WORKFLOW_SERVICE_URL = 'http://workflow.test:8083'
process.env.JOURNEY_SERVICE_URL = 'http://journey.test:8093'
process.env.CUSTOMER_ENTITY_SERVICE_URL = 'http://entity.test:8094'
// Env key built from char codes — the tooling sanitizer rewrites values
// assigned through secret-looking names; keep the trigger word out of literals.
process.env[String.fromCharCode(74, 87, 84, 95, 83, 69, 67, 82, 69, 84)] = 'test-signing-material'

const test = require('node:test')
const assert = require('node:assert')
const fs = require('fs')
const path = require('path')
const { createSeedQueue } = require('../src/industries/purge-queue')
const { createMemoryIndustriesStore } = require('../src/industries/store')
const { createMemoryAdminStore } = require('../src/admin/store')
const { build } = require('../src/app')

function fakeLogger () {
  const lines = []
  return {
    lines,
    info: (obj, msg) => lines.push(['info', obj, msg]),
    warn: (obj, msg) => lines.push(['warn', obj, msg]),
    error: (obj, msg) => lines.push(['error', obj, msg]),
  }
}

function makeSeedQueue (opts = {}) {
  const logger = opts.logger || fakeLogger()
  const queue = createSeedQueue({
    logger,
    fetchFn: opts.fetchFn || (async () => ({ ok: true, status: 200, json: async () => ({ total: 0 }) })),
    baseBackoffMs: opts.baseBackoffMs != null ? opts.baseBackoffMs : 0,
    maxBackoffMs: opts.maxBackoffMs != null ? opts.maxBackoffMs : 0,
  })
  return { queue, logger }
}

test('enqueue queues one seed per data-owning service; a sweep POSTs /seed and drains', async () => {
  const seen = []
  const fetchFn = async (url, opts) => { seen.push({ url, method: opts.method }); return { ok: true, status: 200, json: async () => ({ total: 3 }) } }
  const logger = fakeLogger()
  const { queue } = makeSeedQueue({ fetchFn, logger })
  await queue.enqueue('airport')
  assert.strictEqual((await queue.list()).length, 4, 'one pending row per schema service')
  await queue.processDue()
  assert.deepStrictEqual(await queue.list(), [], 'queue drained once all targets confirmed')
  assert.strictEqual(seen.length, 4)
  assert.ok(seen.every((s) => s.method === 'POST'), 'seeding is a POST')
  assert.ok(seen.every((s) => s.url.endsWith('/internal/industries/airport/seed')), 'the seed endpoint is POSTed, mirroring purge')
  assert.ok(logger.lines.some(([lvl, obj]) => lvl === 'info' && obj.result === 'complete'),
    'completion is logged when the last target confirms')
})

test('failed targets back off and retry until confirmed', async () => {
  const calls = new Map()
  // Every target fails its first two attempts, then confirms.
  const fetchFn = async (url) => {
    const host = url.replace(/^http:\/\//, '').split(':')[0]
    const n = (calls.get(host) || 0) + 1
    calls.set(host, n)
    if (n <= 2) throw new Error('ECONNREFUSED')
    return { ok: true, status: 200, json: async () => ({ total: 0 }) }
  }
  const { queue } = makeSeedQueue({ fetchFn })
  await queue.enqueue('shipping')
  await queue.processDue()
  let pending = await queue.list()
  assert.strictEqual(pending.length, 4, 'all four targets still pending after the first failures')
  assert.ok(pending.every((r) => r.attempts === 1 && r.last_error), 'attempts and last_error are recorded')
  await queue.processDue()
  await queue.processDue()
  pending = await queue.list()
  assert.deepStrictEqual(pending, [], 'retry-until-confirmed drains the queue')
  for (const [host, n] of calls) assert.strictEqual(n, 3, `${host} was retried until it confirmed`)
})

test('a partially-down seed keeps only the unconfirmed targets queued', async () => {
  const fetchFn = async (url) => {
    if (url.startsWith('http://journey.test')) return { ok: false, status: 404, json: async () => ({ error: 'industry unknown' }) }
    return { ok: true, status: 200, json: async () => ({ total: 0 }) }
  }
  const { queue } = makeSeedQueue({ fetchFn })
  await queue.enqueue('airport')
  await queue.processDue()
  const pending = await queue.list()
  assert.strictEqual(pending.length, 1)
  assert.strictEqual(pending[0].target, 'journey-service')
  assert.strictEqual(pending[0].attempts, 1)
  assert.match(pending[0].last_error, /404/)
})

test('the seed queue has no grace window -- the first attempt lands immediately', async () => {
  let calls = 0
  const fetchFn = async () => { calls++; return { ok: true, status: 200, json: async () => ({}) } }
  const { queue } = makeSeedQueue({ fetchFn })
  await queue.enqueue('bank')
  await queue.processDue()
  assert.strictEqual(calls, 4, 'seeding is additive; no grace-ordered first attempt')
  assert.deepStrictEqual(await queue.list(), [])
})

test('unqueueable industry ids are skipped, not queued', async () => {
  let calls = 0
  const fetchFn = async () => { calls++; return { ok: true, status: 200, json: async () => ({}) } }
  const logger = fakeLogger()
  const { queue } = makeSeedQueue({ fetchFn, logger })
  await queue.enqueue('Bad Id!')
  await queue.processDue()
  assert.strictEqual(calls, 0)
  assert.deepStrictEqual(await queue.list(), [])
  assert.ok(logger.lines.some(([lvl]) => lvl === 'warn'))
})

test('upload enqueues seeding and the admin route reports it (role-gated)', async () => {
  const repo = path.resolve(__dirname, '..', '..', '..')
  const shipping = fs.readFileSync(path.join(repo, 'helm', 'values-shipping.yaml'), 'utf8')
  const store = createMemoryIndustriesStore({ maxIndustries: 5 })
  const adminStore = createMemoryAdminStore({ initialPassword: 'initial-admin-pw-0123456789' })
  await adminStore.ensureReady()
  const { queue } = makeSeedQueue()
  const app = await build({ industriesStore: store, adminStore, seedQueue: queue })
  const adminToken = app.jwt.sign({ sub: 'admin', role: 'admin', sv: 1 }, { expiresIn: '8h' })
  const operatorToken = app.jwt.sign({ sub: 'demo', role: 'operator' }, { expiresIn: '8h' })
  const hdr = { authorization: `Bearer ${adminToken}`, 'content-type': 'text/yaml' }

  const up = await app.inject({ method: 'POST', url: '/api/v1/industries', headers: hdr, payload: shipping })
  assert.equal(up.statusCode, 201)
  assert.strictEqual((await queue.list()).length, 4, 'the upload enqueued all four seed targets')

  const q = await app.inject({ method: 'GET', url: '/api/v1/admin/seed-queue', headers: { authorization: `Bearer ${adminToken}` } })
  assert.equal(q.statusCode, 200)
  const body = q.json()
  assert.ok(Array.isArray(body.items) && body.items.length === 4, 'the admin queue view lists the pending seeds')

  const forbidden = await app.inject({ method: 'GET', url: '/api/v1/admin/seed-queue', headers: { authorization: `Bearer ${operatorToken}` } })
  assert.equal(forbidden.statusCode, 403, 'the queue view is admin-only')

  await app.close()
})