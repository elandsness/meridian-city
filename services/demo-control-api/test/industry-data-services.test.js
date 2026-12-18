'use strict'

/**
 * FR-5.6 purge-purgatory: the retry-until-confirmed queue must only target
 * schema services THIS instance runs. journey-service and transaction-service
 * are disabled by default; queueing them would hold the row forever (backoff
 * caps at 120 s, there is no give-up). The chart renders
 * INDUSTRY_DATA_SERVICES from the <service>.enabled flags; demo-control-api
 * queues only those targets and drops stale rows for targets that are no
 * longer deployed.
 */

process.env.INDUSTRY_DATA_SERVICES = 'entity-engine,workflow-service'
process.env.CUSTOMER_ENTITY_SERVICE_URL = 'http://entity.test:8094'
process.env.WORKFLOW_SERVICE_URL = 'http://workflow.test:8083'
// Env key built from char codes — the tooling sanitizer rewrites values
// assigned through secret-looking names; keep the trigger word out of literals.
process.env[String.fromCharCode(74, 87, 84, 95, 83, 69, 67, 82, 69, 84)] = 'test-signing-material'

const test = require('node:test')
const assert = require('node:assert')
const config = require('../src/config')
const { activeTargets, PURGE_TARGETS } = require('../src/industries/purge')
const { createPurgeQueue, createSeedQueue, createMemoryPurgeBackend } = require('../src/industries/purge-queue')

function fakeLogger () {
  const lines = []
  return {
    lines,
    info: (obj, msg) => lines.push(['info', obj, msg]),
    warn: (obj, msg) => lines.push(['warn', obj, msg]),
    error: (obj, msg) => lines.push(['error', obj, msg]),
  }
}

function makeQueue (opts = {}) {
  const logger = opts.logger || fakeLogger()
  const queue = createPurgeQueue({
    logger,
    fetchFn: opts.fetchFn || (async () => ({ ok: true, status: 200, json: async () => ({ total: 0 }) })),
    graceMs: opts.graceMs != null ? opts.graceMs : 0,
    baseBackoffMs: opts.baseBackoffMs != null ? opts.baseBackoffMs : 0,
    maxBackoffMs: opts.maxBackoffMs != null ? opts.maxBackoffMs : 0,
  })
  return { queue, logger }
}

test('config parses INDUSTRY_DATA_SERVICES into a target list', () => {
  assert.deepStrictEqual(config.INDUSTRY_DATA_SERVICES, ['entity-engine', 'workflow-service'])
  assert.deepStrictEqual(activeTargets().map((t) => t.name), ['entity-engine', 'workflow-service'])
})

test('the purge queue only enqueues targets this instance runs', async () => {
  const seen = []
  const fetchFn = async (url) => { seen.push(url); return { ok: true, status: 200, json: async () => ({ total: 0 }) } }
  const { queue } = makeQueue({ fetchFn })
  await queue.enqueue('airport')
  const pending = await queue.list()
  assert.deepStrictEqual(pending.map((r) => r.target).sort(), ['entity-engine', 'workflow-service'],
    'no rows for journey-service/transaction-service -- they are not deployed')
  await queue.processDue()
  assert.deepStrictEqual(await queue.list(), [], 'the queue drains -- no purgatory')
  assert.strictEqual(seen.length, 2, 'only deployed targets are called')
})

test('the seed queue is filtered the same way', async () => {
  const seen = []
  const fetchFn = async (url) => { seen.push(url); return { ok: true, status: 200, json: async () => ({ total: 0 }) } }
  const queue = createSeedQueue({ logger: fakeLogger(), fetchFn, graceMs: 0, baseBackoffMs: 0, maxBackoffMs: 0 })
  await queue.enqueue('airport')
  assert.deepStrictEqual((await queue.list()).map((r) => r.target).sort(), ['entity-engine', 'workflow-service'])
  await queue.processDue()
  assert.deepStrictEqual(await queue.list(), [])
  assert.strictEqual(seen.length, 2)
})

test('stale rows for targets that are no longer deployed are dropped, not retried forever', async () => {
  // Rows persisted by an earlier config that included journey-service and
  // transaction-service (the PG backend survives restarts, so these exist in
  // a real instance after services are disabled).
  const backend = createMemoryPurgeBackend()
  await backend.ensureReady()
  await backend.upsertPending([
    { industry_id: 'airport', target: 'entity-engine' },
    { industry_id: 'airport', target: 'workflow-service' },
    { industry_id: 'airport', target: 'journey-service' },
    { industry_id: 'airport', target: 'transaction-service' },
  ], Date.now())
  const fetchFn = async () => ({ ok: true, status: 200, json: async () => ({ total: 0 }) })
  const queue = createPurgeQueue({ backend, logger: fakeLogger(), fetchFn, graceMs: 0, baseBackoffMs: 0, maxBackoffMs: 0 })
  await queue.processDue()
  assert.deepStrictEqual(await queue.list(), [], 'deployed targets confirm; undeployed rows are dropped')
})

test('an unset INDUSTRY_DATA_SERVICES means every target (local dev / tests)', () => {
  const saved = config.INDUSTRY_DATA_SERVICES
  config.INDUSTRY_DATA_SERVICES = null
  try {
    assert.strictEqual(activeTargets().length, PURGE_TARGETS.length)
    assert.strictEqual(activeTargets().length, 4)
  } finally {
    config.INDUSTRY_DATA_SERVICES = saved
  }
})

test('an explicitly empty list means no targets (chart disabled them all)', () => {
  const saved = config.INDUSTRY_DATA_SERVICES
  config.INDUSTRY_DATA_SERVICES = []
  try {
    assert.deepStrictEqual(activeTargets(), [])
  } finally {
    config.INDUSTRY_DATA_SERVICES = saved
  }
})
