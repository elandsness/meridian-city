'use strict'

process.env.TRANSACTION_SERVICE_URL = 'http://transaction.test:8090'
process.env.WORKFLOW_SERVICE_URL = 'http://workflow.test:8083'
process.env.JOURNEY_SERVICE_URL = 'http://journey.test:8093'
process.env.CUSTOMER_ENTITY_SERVICE_URL = 'http://entity.test:8094'

const test = require('node:test')
const assert = require('node:assert')
const { purgeIndustryRows } = require('../src/industries/purge')

function fakeLogger () {
  const lines = []
  return {
    lines,
    info: (obj, msg) => lines.push(['info', obj, msg]),
    warn: (obj, msg) => lines.push(['warn', obj, msg]),
    error: (obj, msg) => lines.push(['error', obj, msg]),
  }
}

test('purge hits every schema service and reports totals', async () => {
  const seen = []
  const fetchFn = async (url) => {
    seen.push(url)
    return { ok: true, status: 200, json: async () => ({ total: 3 }) }
  }
  const res = await purgeIndustryRows('airport', { fetchFn, logger: fakeLogger() })
  assert.strictEqual(res.results.length, 4)
  assert.ok(res.results.every((r) => r.ok))
  assert.deepStrictEqual(seen, [
    'http://entity.test:8094/internal/industries/airport/purge',
    'http://journey.test:8093/internal/industries/airport/purge',
    'http://transaction.test:8090/internal/industries/airport/purge',
    'http://workflow.test:8083/internal/industries/airport/purge',
  ])
})

test('retries a failing target then succeeds', async () => {
  let calls = 0
  const fetchFn = async () => {
    calls++
    if (calls < 3) throw new Error('ECONNREFUSED')
    return { ok: true, status: 200, json: async () => ({ total: 0 }) }
  }
  const res = await purgeIndustryRows('city', { fetchFn, logger: fakeLogger(), attempts: 3 })
  assert.strictEqual(calls, 3 + 3) // first target retried twice, rest once each
  assert.ok(res.results.every((r) => r.ok))
})

test('never throws when every target fails', async () => {
  const fetchFn = async () => { throw new Error('down') }
  const logger = fakeLogger()
  const res = await purgeIndustryRows('city', { fetchFn, logger, attempts: 1 })
  assert.ok(res.results.every((r) => !r.ok))
  assert.ok(logger.lines.some(([lvl]) => lvl === 'error'))
})

test('skips an unpurgeable industry id', async () => {
  const logger = fakeLogger()
  let called = false
  const fetchFn = async () => { called = true; return { ok: true, status: 200, json: async () => ({}) } }
  const res = await purgeIndustryRows('Bad Id!', { fetchFn, logger })
  assert.deepStrictEqual(res.results, [])
  assert.strictEqual(called, false)
  assert.ok(logger.lines.some(([lvl]) => lvl === 'warn'))
})
