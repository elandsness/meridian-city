// GENERATED from libs/fault-agent/node/faultAgent.test.js -- edit there, then run scripts/sync-fault-agent.sh
'use strict'

// Canonical fault-agent tests -- synced into every Node service next to src/faultAgent.js.
// No framework needed: Express/Fastify are exercised through minimal fakes.

const test = require('node:test')
const assert = require('node:assert/strict')
const path = require('node:path')
const fs = require('node:fs')

const local = path.join(__dirname, 'faultAgent.js')
const { createFaultAgent, FaultRegistry, FaultInjectedError, globMatches, applies, unitOfWork, FAULT_SQL } =
  require(fs.existsSync(local) ? local : path.join(__dirname, '..', 'src', 'faultAgent.js'))

const spec = (id, type, { rate = 1, match = {}, params = {} } = {}) => ({ id, failure_id: 'f', type, rate, match, params })

function fakeRes () {
  return {
    statusCode: 200,
    body: undefined,
    status (c) { this.statusCode = c; return this },
    json (b) { this.body = b; return this },
  }
}

async function runExpress (mw, method, url, body) {
  const res = fakeRes()
  let nextArg = 'not-called'
  await new Promise((resolve) => {
    const done = (arg) => { nextArg = arg; resolve() }
    const resJson = res.json.bind(res)
    res.json = (b) => { resJson(b); resolve(); return res }
    mw({ method, url, originalUrl: url, body }, res, done)
  })
  return { res, nextArg }
}

test('globs are anchored and segment-aware; query strings are ignored by callers', () => {
  assert.ok(globMatches('/api/v1/bills/**', '/api/v1/bills'))
  assert.ok(globMatches('/api/v1/bills/**', '/api/v1/bills/1/pay'))
  assert.ok(!globMatches('/api/v1/bills/**', '/api/v1/billsx'))
  assert.ok(globMatches('/api/v1/*', '/api/v1/x'))
  assert.ok(!globMatches('/api/v1/*', '/api/v1/x/y'))
  assert.ok(!globMatches('/api.v1', '/apixv1'))
  assert.ok(globMatches(null, '/x'))
})

test('matching: route/method only for requests; rate rolled once per unit of work', () => {
  const req = unitOfWork({ path: '/api/v1/x', method: 'POST' })
  assert.ok(applies(spec('a', 'latency', { match: { route: '/api/**', method: 'post' } }), req))
  assert.ok(!applies(spec('b', 'latency', { match: { method: 'GET' } }), req))
  assert.ok(!applies(spec('c', 'db_error', { match: { route: '/**' } }), unitOfWork()))
  assert.ok(applies(spec('d', 'db_error'), unitOfWork()))
  let hits = 0
  for (let i = 0; i < 2000; i++) {
    const uow = unitOfWork()
    const s = spec('half', 'db_error', { rate: 0.5 })
    const first = applies(s, uow)
    for (let k = 0; k < 5; k++) assert.equal(applies(s, uow), first)
    if (first) hits++
  }
  assert.ok(hits > 850 && hits < 1150, `~50%, got ${hits}`)
})

test('registry: full replacement, rejection of unsupported types, lease expiry', () => {
  let now = 1_000_000
  const r = new FaultRegistry({ serviceName: 'svc', now: () => now })
  const res = r.replace(60, [spec('ok', 'latency'), spec('nope', 'iot_anomaly'), spec('db', 'db_error')])
  assert.deepEqual(res.applied, ['ok'])
  assert.deepEqual(res.rejected.map((x) => x.id).sort(), ['db', 'nope'])
  r.replace(60, [])
  assert.deepEqual(r.active(), [])
  r.replace(60, [spec('ok', 'latency')])
  now += 61_000
  assert.deepEqual(r.active(), [])
  assert.equal(r.leaseExpiresAt(), null)
  assert.ok(r.expireIfLapsed())
})

test('express: admin API, http_error with status, exception, latency, exclusions', async () => {
  const agent = createFaultAgent({ serviceName: 'svc', database: true })
  const mw = agent.express()
  try {
    let { res } = await runExpress(mw, 'PUT', '/admin/faults', { lease_seconds: 30, faults: [spec('e', 'http_error', { match: { route: '/api/**' }, params: { status: 502, message: 'down' } })] })
    assert.deepEqual(res.body.applied, ['e'])
    ;({ res } = await runExpress(mw, 'GET', '/admin/faults'))
    assert.ok(res.body.capabilities.includes('db_error'))
    assert.equal(res.body.faults[0].id, 'e')

    ;({ res } = await runExpress(mw, 'GET', '/api/v1/x?y=1'))
    assert.equal(res.statusCode, 502)
    assert.equal(res.body.fault_injected, true)
    let { nextArg } = await runExpress(mw, 'GET', '/other')
    assert.equal(nextArg, undefined, 'unmatched route passes through')
    ;({ nextArg } = await runExpress(mw, 'GET', '/health'))
    assert.equal(nextArg, undefined)

    agent.registry.replace(60, [spec('x', 'exception', { params: { message: 'boom' } })])
    ;({ nextArg } = await runExpress(mw, 'GET', '/api/v1/x'))
    assert.ok(nextArg instanceof FaultInjectedError)
    assert.equal(nextArg.message, 'boom')

    agent.registry.replace(60, [spec('l', 'latency', { params: { delay_ms: 120 } })])
    const t0 = Date.now()
    await runExpress(mw, 'GET', '/api/v1/x')
    assert.ok(Date.now() - t0 >= 110)

    ;({ res } = await runExpress(mw, 'DELETE', '/admin/faults'))
    assert.deepEqual(agent.registry.active(), [])
  } finally {
    agent.stop()
  }
})

test('fastify: admin routes + onRequest hook short-circuit with the configured status', async () => {
  const agent = createFaultAgent({ serviceName: 'gw' })
  const routes = {}
  let hook
  const app = { route: (r) => { routes[r.method] = r.handler }, addHook: (name, fn) => { if (name === 'onRequest') hook = fn } }
  agent.installFastify(app)
  try {
    const reply = () => ({ code (c) { this.statusCode = c; return this }, send (b) { this.body = b; return this } })
    const put = await routes.PUT({ body: { lease_seconds: 60, faults: [spec('e', 'http_error', { params: { status: 503 } })] } }, reply())
    assert.deepEqual(put.body.applied, ['e'])
    const r = reply()
    await hook({ url: '/api/v1/x', method: 'GET' }, r)
    assert.equal(r.statusCode, 503)
    const passthrough = reply()
    await hook({ url: '/health', method: 'GET' }, passthrough)
    assert.equal(passthrough.statusCode, undefined)
    agent.registry.replace(60, [spec('x', 'exception')])
    await assert.rejects(hook({ url: '/api/v1/x', method: 'GET' }, reply()), FaultInjectedError)
  } finally {
    agent.stop()
  }
})

test('pg: db_error runs the failing statement on a real connection; db_unavailable times out', async () => {
  const agent = createFaultAgent({ serviceName: 'svc', database: true })
  const executed = []
  const client = {
    async query (sql) {
      if (sql === FAULT_SQL) { const e = new Error('relation does not exist'); e.code = '42P01'; throw e }
      executed.push(sql)
      return { rows: [] }
    },
    release () {},
  }
  const pool = { async query (sql) { return client.query(sql) }, async connect () { return client } }
  agent.wrapPgPool(pool)
  try {
    await pool.query('SELECT 1')
    assert.deepEqual(executed, ['SELECT 1'])

    agent.registry.replace(60, [spec('d', 'db_error')])
    await assert.rejects(pool.query('SELECT 2'), (e) => e.code === '42P01')
    await assert.rejects(pool.connect(), (e) => e.code === '42P01')
    assert.deepEqual(executed, ['SELECT 1'], 'real statement not executed')

    agent.registry.replace(60, [spec('u', 'db_unavailable', { params: { timeout_ms: 50 } })])
    const t0 = Date.now()
    await assert.rejects(pool.query('SELECT 3'), /timeout exceeded/)
    assert.ok(Date.now() - t0 >= 45)

    // Request-scoped DB faults only hit work inside that request's unit of work.
    agent.registry.replace(60, [spec('r', 'db_error', { match: { route: '/api/v1/messages/**' } })])
    await pool.query('SELECT 4')
    await assert.rejects(agent.runInUnitOfWork({ path: '/api/v1/messages/x', method: 'GET' }, () => pool.query('SELECT 5')))
    assert.deepEqual(executed, ['SELECT 1', 'SELECT 4'])
  } finally {
    agent.stop()
  }
})

test('memory_leak grows to cap and releases', () => {
  const agent = createFaultAgent({ serviceName: 'svc' })
  agent.registry.replace(60, [spec('m', 'memory_leak', { params: { cap_mb: 3, ramp_seconds: 0 } })])
  agent.memory.sync()
  assert.equal(agent.memory.retainedMb, 3)
  agent.registry.replace(60, [])
  agent.memory.sync()
  assert.equal(agent.memory.retainedMb, 0)
  agent.stop()
})
