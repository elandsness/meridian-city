'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')

const { Catalog } = require('../src/failures/catalog')
const { resolveParams, substitute } = require('../src/failures/params')
const { planConflictKeys, keysConflict } = require('../src/failures/plan')
const { DEFAULT_CAPABILITIES } = require('../src/failures/capabilities')
const { TARGETS, industry } = require('./helpers')

const catalog = (entries, targets = TARGETS) => new Catalog(industry(entries), { targets, capabilities: DEFAULT_CAPABILITIES })

test('params: defaults fill in, bounds are enforced with 422', () => {
  const decls = [{ name: 'rate', type: 'number', min: 5, max: 100, default: 30, unit: '%' }]
  assert.deepEqual(resolveParams(decls, {}), { rate: 30 })
  assert.deepEqual(resolveParams(decls, { rate: '55' }), { rate: 55 })
  assert.throws(() => resolveParams(decls, { rate: 500 }), (e) => e.statusCode === 422)
  assert.throws(() => resolveParams(decls, { rate: 'lots' }), (e) => e.statusCode === 422)
})

test('params: select must be one of the options', () => {
  const decls = [{ name: 'target', type: 'select', options: ['a', 'b'], default: 'a' }]
  assert.deepEqual(resolveParams(decls, {}), { target: 'a' })
  assert.throws(() => resolveParams(decls, { target: 'zzz' }), (e) => e.statusCode === 422)
})

test('substitution: "$param" only, % params become fractions, unknown refs fail', () => {
  const decls = [{ name: 'rate', unit: '%' }, { name: 'delay_ms' }]
  const out = substitute({ rate: '$rate', params: { delay_ms: '$delay_ms', note: 'cost $5' }, list: ['$rate'] }, { rate: 30, delay_ms: 2000 }, decls)
  assert.deepEqual(out, { rate: 0.3, params: { delay_ms: 2000, note: 'cost $5' }, list: [0.3] })
  assert.throws(() => substitute('$nope', {}, decls), (e) => e.statusCode === 422)
})

test('plan: business_exception "*" fans out to every entity service that owns exceptions', () => {
  const c = catalog({ biz: { steps: [{ at: 0, actions: [{ type: 'business_exception', rate: '$rate', params: { exceptions: '*' } }] }], params: [{ name: 'rate', default: 30, unit: '%' }] } })
  const { plan } = c.plan('biz')
  const actions = plan.steps[0].actions
  assert.deepEqual(actions.map((a) => a.target).sort(), ['customer-entity-service', 'ops-entity-service'])
  for (const a of actions) {
    assert.equal(a.rate, 0.3)
    assert.equal(a.params.exceptions, '*')
    assert.equal(a.params.salt, 'biz')
    assert.equal(a.failure_id, 'biz')
  }
})

test('plan: named exceptions go only to the service whose entity owns them', () => {
  const c = catalog({ bag: { steps: [{ actions: [{ type: 'business_exception', rate: 0.2, params: { exceptions: ['lost-bag'] } }] }] } })
  const actions = c.plan('bag').plan.steps[0].actions
  assert.equal(actions.length, 1)
  assert.equal(actions[0].target, 'ops-entity-service')
  assert.deepEqual(actions[0].params.exceptions, ['lost-bag'])
})

test('plan: problems surface as 422 and make the failure unavailable', () => {
  const c = catalog({
    unknownException: { steps: [{ actions: [{ type: 'business_exception', params: { exceptions: ['nope'] } }] }] },
    notDeployed: { steps: [{ actions: [{ type: 'latency', target: 'weather-service' }] }] },
    unsupported: { steps: [{ actions: [{ type: 'llm_latency', target: 'analytics-service' }] }] },
    badType: { steps: [{ actions: [{ type: 'explode', target: 'ai-service' }] }] },
    empty: { steps: [] },
    ok: { steps: [{ actions: [{ type: 'llm_latency', target: 'ai-service', params: { delay_ms: 5000 } }] }] },
  })
  for (const id of ['unknownException', 'notDeployed', 'unsupported', 'badType', 'empty']) {
    assert.throws(() => c.plan(id), (e) => e.statusCode === 422, id)
    const d = c.describe(id)
    assert.equal(d.available, false, id)
    assert.ok(d.unavailable_reason, id)
  }
  assert.equal(c.describe('ok').available, true)
  assert.throws(() => c.plan('missing'), (e) => e.statusCode === 404)
})

test('catalog: "*" exceptions are unavailable when the industry declares none', () => {
  const c = new Catalog({ entities: {}, failures: { catalog: { biz: { steps: [{ actions: [{ type: 'business_exception', params: { exceptions: '*' } }] }] } } } },
    { targets: TARGETS, capabilities: DEFAULT_CAPABILITIES })
  assert.equal(c.describe('biz').available, false)
})

test('catalog: optionsFrom resolves services by capability, IoT device types and exceptions', () => {
  const c = catalog({
    slow: {
      params: [{ name: 'target', type: 'select', optionsFrom: 'services', default: 'ops-entity-service' }],
      steps: [{ actions: [{ type: 'db_error', target: '$target' }] }],
    },
    iot: {
      params: [{ name: 'device_type', type: 'select', optionsFrom: 'iotDeviceTypes' }, { name: 'x', type: 'select', optionsFrom: 'exceptions' }],
      steps: [{ actions: [{ type: 'iot_anomaly', params: { device_type: '$device_type' } }] }],
    },
  })
  const slow = c.describe('slow').params[0]
  assert.ok(slow.options.includes('customer-entity-service'))
  assert.ok(slow.options.includes('analytics-service'))
  assert.ok(!slow.options.includes('iot-simulator'), 'iot-simulator has no db_error')
  assert.equal(slow.default, 'ops-entity-service')

  const [deviceType, exceptions] = c.describe('iot').params
  assert.deepEqual(deviceType.options, ['gate_sensor', 'security_camera'])
  assert.equal(deviceType.default, 'gate_sensor')
  assert.deepEqual(exceptions.options.sort(), ['boarding-denied', 'lost-bag'])
  assert.equal(c.plan('iot').plan.steps[0].actions[0].target, 'iot-simulator')
})

test('catalog: steps are sorted by `at`; `actions` shorthand is step 0; clear is clamped', () => {
  const c = catalog({
    staged: {
      clear: { mode: 'auto', minutes: 500, min: 1, max: 30 },
      steps: [
        { at: 90, actions: [{ type: 'latency', target: 'ai-service' }] },
        { at: 0, actions: [{ type: 'http_error', target: 'ai-service' }] },
      ],
    },
    short: { actions: [{ type: 'latency', target: 'ai-service' }] },
  })
  assert.deepEqual(c.plan('staged').plan.steps.map((s) => s.at), [0, 90])
  assert.deepEqual(c.describe('staged').clear, { mode: 'auto', minutes: 30, min: 1, max: 30 })
  assert.equal(c.plan('short').plan.steps.length, 1)
  assert.equal(c.describe('short').category, 'application')
})

test('conflict keys: same target+type+match conflict; different match or type do not', () => {
  const c = catalog({
    a: { steps: [{ actions: [{ type: 'latency', target: 'ai-service', match: { route: '/api/v1/**' } }] }] },
    b: { steps: [{ actions: [{ type: 'latency', target: 'ai-service', match: { route: '/api/v1/**', method: null } }] }] },
    c: { steps: [{ actions: [{ type: 'latency', target: 'ai-service', match: { route: '/api/v1/chat' } }] }] },
    d: { steps: [{ actions: [{ type: 'http_error', target: 'ai-service', match: { route: '/api/v1/**' } }] }] },
  })
  const keys = (id) => planConflictKeys(c.plan(id).plan)
  const clash = (x, y) => keys(x).some((k) => keys(y).some((o) => keysConflict(k, o)))
  assert.equal(clash('a', 'b'), true, 'null match fields are ignored')
  assert.equal(clash('a', 'c'), false)
  assert.equal(clash('a', 'd'), false)
})

test('conflict keys: business "*" conflicts with any named exception on the same service', () => {
  const c = catalog({
    all: { steps: [{ actions: [{ type: 'business_exception', params: { exceptions: '*' } }] }] },
    bag: { steps: [{ actions: [{ type: 'business_exception', params: { exceptions: ['lost-bag'] } }] }] },
    pax: { steps: [{ actions: [{ type: 'business_exception', params: { exceptions: ['boarding-denied'] } }] }] },
  })
  const keys = (id) => planConflictKeys(c.plan(id).plan)
  const clash = (x, y) => keys(x).some((k) => keys(y).some((o) => keysConflict(k, o)))
  assert.equal(clash('all', 'bag'), true)
  assert.equal(clash('bag', 'pax'), false)
})

test('catalog: fixed_targets lists hard-wired and auto-routed services, not operator-chosen ones', () => {
  const c = catalog({
    pick: {
      params: [{ name: 'target', type: 'select', optionsFrom: 'services', default: 'ai-service' }],
      steps: [{ actions: [{ type: 'latency', target: '$target' }] }],
    },
    fixed: { steps: [{ actions: [{ type: 'llm_latency', target: 'ai-service' }] }] },
    staged: {
      steps: [
        { actions: [{ type: 'db_error', target: 'ops-entity-service' }] },
        { at: 60, actions: [{ type: 'business_exception', params: { exceptions: '*' } }] },
      ],
    },
    broken: { steps: [{ actions: [{ type: 'latency', target: 'weather-service' }] }] },
  })
  assert.deepEqual(c.describe('pick').fixed_targets, [])
  assert.deepEqual(c.describe('fixed').fixed_targets, ['ai-service'])
  assert.deepEqual(c.describe('staged').fixed_targets.sort(), ['customer-entity-service', 'ops-entity-service'])
  assert.deepEqual(c.describe('broken').fixed_targets, [])
  const pick = c.describe('pick').params[0]
  assert.equal(pick.type, 'select')
  assert.ok(pick.options.length > 1 && pick.options.includes('ai-service'))
})
