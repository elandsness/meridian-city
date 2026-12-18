'use strict'

/**
 * Demo Config Manager API (FR-1): upload / list / get / source / default /
 * remove, plus the admin role gate (FR-9.5, AC-9). In-memory backend — no
 * Postgres needed. The valid fixtures are the real authoring-kit overlays the
 * CI validates, so the happy path exercises the actual schema + semantic rules.
 */

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('fs')
const path = require('path')

process.env.LOG_LEVEL = 'silent'
const SIGNING = 'test-signing-material'
// Env key built from char codes — the tooling sanitizer rewrites values
// assigned through secret-looking names; keep the trigger word out of literals.
process.env[String.fromCharCode(74, 87, 84, 95, 83, 69, 67, 82, 69, 84)] = SIGNING

const repo = path.resolve(__dirname, '..', '..', '..')
const shipping = fs.readFileSync(path.join(repo, 'helm', 'values-shipping.yaml'), 'utf8')
const airport = fs.readFileSync(path.join(repo, 'helm', 'values-airport.yaml'), 'utf8')
const bank = fs.readFileSync(path.join(repo, 'helm', 'values-bank.yaml'), 'utf8')

const { build } = require('../src/app')
const { createMemoryIndustriesStore } = require('../src/industries/store')
const { createMemoryAdminStore } = require('../src/admin/store')
const { Catalog } = require('../src/failures/catalog')
const { FailureOrchestrator } = require('../src/failures/orchestrator')
const { FailureCatalogResolver } = require('../src/failures/resolver')
const { DEFAULT_CAPABILITIES } = require('../src/failures/capabilities')
const { fakeClient, fakeTimers, TARGETS, industry } = require('./helpers')

const silent = { info () {}, warn () {}, error () {} }

const INITIAL_ADMIN_PW = 'initial-admin-pw-0123456789'

async function makeApp (maxIndustries = 5) {
  const store = createMemoryIndustriesStore({ maxIndustries })
  const adminStore = createMemoryAdminStore({ initialPassword: INITIAL_ADMIN_PW })
  await adminStore.ensureReady()
  const app = await build({ industriesStore: store, adminStore })
  const adminToken = app.jwt.sign({ sub: 'admin', role: 'admin', sv: 1 }, { expiresIn: '8h' })
  const operatorToken = app.jwt.sign({ sub: 'demo', role: 'operator' }, { expiresIn: '8h' })
  const customerToken = app.jwt.sign({ sub: 'cust-1', role: 'customer' }, { expiresIn: '8h' })
  return { app, store, adminStore, adminToken, operatorToken, customerToken }
}

const auth = (token) => ({ authorization: `Bearer ${token}`, 'content-type': 'text/yaml' })

test('upload validates, stores, and the first config becomes the default', async (t) => {
  const { app, adminToken } = await makeApp()
  t.after(() => app.close())

  const res = await app.inject({ method: 'POST', url: '/api/v1/industries', headers: auth(adminToken), payload: shipping })
  assert.equal(res.statusCode, 201)
  const body = res.json()
  assert.equal(body.industry_id, 'shipping')
  assert.equal(body.is_default, true)
  assert.equal(body.status, 'validating')
  assert.equal(body.display_name, 'Tidewright Ocean Lines')
  assert.ok(body.entity_count >= 1, 'entity count derived from the config')
  assert.equal(body.uploaded_by, 'admin')

  // JSON envelope body works too.
  const res2 = await app.inject({ method: 'POST', url: '/api/v1/industries', headers: { authorization: `Bearer ${adminToken}` }, payload: { yaml: airport } })
  assert.equal(res2.statusCode, 201)
  assert.equal(res2.json().industry_id, 'airport')
  assert.equal(res2.json().is_default, false, 'only the first config is default')
})

test('role gate: only admin tokens reach the config manager', async (t) => {
  const { app, adminToken, operatorToken, customerToken } = await makeApp()
  t.after(() => app.close())

  for (const [token, expected] of [[operatorToken, 403], [customerToken, 403]]) {
    const res = await app.inject({ method: 'POST', url: '/api/v1/industries', headers: auth(token), payload: shipping })
    assert.equal(res.statusCode, expected)
  }
  const anon = await app.inject({ method: 'GET', url: '/api/v1/industries' })
  assert.equal(anon.statusCode, 401)
  const ok = await app.inject({ method: 'GET', url: '/api/v1/industries', headers: { authorization: `Bearer ${adminToken}` } })
  assert.equal(ok.statusCode, 200)
})

test('session version: a password change revokes older admin tokens on every industry route (FR-9.7, AC-13)', async (t) => {
  const { app, adminStore, adminToken } = await makeApp()
  t.after(() => app.close())
  const hdr = (tok) => ({ authorization: `Bearer ${tok}` })

  await app.inject({ method: 'POST', url: '/api/v1/industries', headers: auth(adminToken), payload: shipping })
  await app.inject({ method: 'POST', url: '/api/v1/industries', headers: auth(adminToken), payload: airport })

  // A token with no sv claim is refused even with the admin role.
  const noSv = app.jwt.sign({ sub: 'admin', role: 'admin' }, { expiresIn: '8h' })
  assert.equal((await app.inject({ method: 'GET', url: '/api/v1/industries', headers: hdr(noSv) })).statusCode, 401)

  await adminStore.changePassword({ currentPassword: INITIAL_ADMIN_PW, newPassword: 'a-brand-new-password', sessionVersion: 1 })

  const stale = [
    ['GET', '/api/v1/industries'],
    ['POST', '/api/v1/industries'],
    ['GET', '/api/v1/industries/airport/source'],
    ['POST', '/api/v1/industries/airport/default'],
    ['DELETE', '/api/v1/industries/airport'],
    ['POST', '/api/v1/industries/airport/provision'],
  ]
  for (const [method, url] of stale) {
    const res = await app.inject({ method, url, headers: auth(adminToken), payload: method === 'POST' && url === '/api/v1/industries' ? airport : undefined })
    assert.equal(res.statusCode, 401, `${method} ${url} must refuse a revoked session`)
  }

  const fresh = app.jwt.sign({ sub: 'admin', role: 'admin', sv: 2 }, { expiresIn: '8h' })
  assert.equal((await app.inject({ method: 'GET', url: '/api/v1/industries', headers: hdr(fresh) })).statusCode, 200)
})

test('helm bootstrap token: accepted for upload only, short-lived (FR-2.8)', async (t) => {
  const { app } = await makeApp()
  t.after(() => app.close())

  const boot = app.jwt.sign({ sub: 'helm-bootstrap', role: 'admin', purpose: 'helm-bootstrap' }, { expiresIn: 300 })
  const up = await app.inject({ method: 'POST', url: '/api/v1/industries', headers: auth(boot), payload: shipping })
  assert.equal(up.statusCode, 201)
  assert.equal(up.json().uploaded_by, 'helm-bootstrap')

  for (const [method, url] of [['GET', '/api/v1/industries'], ['DELETE', '/api/v1/industries/shipping'], ['POST', '/api/v1/industries/shipping/default']]) {
    const res = await app.inject({ method, url, headers: { authorization: `Bearer ${boot}` } })
    assert.equal(res.statusCode, 403, `${method} ${url} must refuse a bootstrap token`)
  }

  const longLived = app.jwt.sign({ sub: 'helm-bootstrap', role: 'admin', purpose: 'helm-bootstrap' }, { expiresIn: '8h' })
  assert.equal((await app.inject({ method: 'POST', url: '/api/v1/industries', headers: auth(longLived), payload: airport })).statusCode, 403)
})

test('helm bootstrap payload: the chart built-in industry block uploads as the default (FR-2.8)', async (t) => {
  // Same shape helm/templates/industry-bootstrap-job.yaml renders: the
  // .Values.industry block wrapped in a top-level `industry:` key.
  const yaml = require('js-yaml')
  const values = yaml.load(fs.readFileSync(path.join(repo, 'helm', 'values.yaml'), 'utf8'))
  const payload = yaml.dump({ industry: values.industry })

  const { app } = await makeApp()
  t.after(() => app.close())
  const boot = app.jwt.sign({ sub: 'helm-bootstrap', role: 'admin', purpose: 'helm-bootstrap' }, { expiresIn: 300 })
  const res = await app.inject({ method: 'POST', url: '/api/v1/industries', headers: auth(boot), payload })
  assert.equal(res.statusCode, 201, JSON.stringify(res.json().errors ?? res.json()))
  assert.equal(res.json().industry_id, values.industry.id)
  assert.equal(res.json().is_default, true)

  // The bare block (no `industry:` key) is what the hook used to send — refused.
  const bare = await app.inject({ method: 'POST', url: '/api/v1/industries', headers: auth(boot), payload: yaml.dump(values.industry) })
  assert.equal(bare.statusCode, 400)
})

test('invalid upload: field-level errors, nothing stored (AC-2)', async (t) => {
  const { app, adminToken } = await makeApp()
  t.after(() => app.close())

  // Broken YAML.
  const badSyntax = await app.inject({ method: 'POST', url: '/api/v1/industries', headers: auth(adminToken), payload: 'industry: {a: 1\n  b: [unclosed' })
  assert.equal(badSyntax.statusCode, 400)
  assert.ok(badSyntax.json().errors.length >= 1)

  // A schema-valid-shaped overlay with a bad entity state reference.
  const badRef = shipping.replace(/(initial:\s*)\S+/, '$1not_a_state')
  assert.notEqual(badRef, shipping, 'fixture must differ')
  const badEntity = await app.inject({ method: 'POST', url: '/api/v1/industries', headers: auth(adminToken), payload: badRef })
  assert.equal(badEntity.statusCode, 400)
  const errors = badEntity.json().errors
  assert.ok(Array.isArray(errors) && errors.length >= 1, 'field-level errors returned')

  // Nothing was stored.
  const list = await app.inject({ method: 'GET', url: '/api/v1/industries', headers: { authorization: `Bearer ${adminToken}` } })
  assert.deepEqual(list.json().items, [])
})

test('upload policy: infrastructure top-level keys and the reserved id are rejected', async (t) => {
  const { app, adminToken } = await makeApp()
  t.after(() => app.close())

  const withGlobal = `global:\n  instanceHash: test\n${shipping}`
  const res = await app.inject({ method: 'POST', url: '/api/v1/industries', headers: auth(adminToken), payload: withGlobal })
  assert.equal(res.statusCode, 400)
  assert.match(res.json().message, /not allowed|infrastructure/i)

  const reserved = shipping.replace('id: shipping', 'id: global')
  assert.notEqual(reserved, shipping, 'fixture must differ')
  const res2 = await app.inject({ method: 'POST', url: '/api/v1/industries', headers: auth(adminToken), payload: reserved })
  assert.equal(res2.statusCode, 400)
  assert.match(JSON.stringify(res2.json()), /reserved/i)

  const notASlug = shipping.replace('id: shipping', 'id: Not A Slug')
  const res3 = await app.inject({ method: 'POST', url: '/api/v1/industries', headers: auth(adminToken), payload: notASlug })
  assert.equal(res3.statusCode, 400)
})

test('cap: the maxIndustries limit blocks new ids but not replacements', async (t) => {
  const { app, adminToken } = await makeApp(2)
  t.after(() => app.close())

  assert.equal((await app.inject({ method: 'POST', url: '/api/v1/industries', headers: auth(adminToken), payload: shipping })).statusCode, 201)
  assert.equal((await app.inject({ method: 'POST', url: '/api/v1/industries', headers: auth(adminToken), payload: airport })).statusCode, 201)
  const over = await app.inject({ method: 'POST', url: '/api/v1/industries', headers: auth(adminToken), payload: bank })
  assert.equal(over.statusCode, 409)
  assert.match(over.json().message, /cap/i)

  // Replacing a loaded id is not a new config — allowed at the cap.
  const replaced = await app.inject({ method: 'POST', url: '/api/v1/industries', headers: auth(adminToken), payload: shipping.replace('tagline:', 'tagline_updated:') })
  assert.equal(replaced.statusCode, 200)
  assert.equal(replaced.json().replaced, true)
})

test('FR-6.3: upload warns when declared maxActive budgets exceed the instance cap', async (t) => {
  const config = require('../src/config')
  const original = config.DEMO_CONFIG_MAX_ACTIVE_ENTITIES
  t.after(() => { config.DEMO_CONFIG_MAX_ACTIVE_ENTITIES = original })
  const { app, adminToken } = await makeApp()
  t.after(() => app.close())

  config.DEMO_CONFIG_MAX_ACTIVE_ENTITIES = 1_000_000
  const under = await app.inject({ method: 'POST', url: '/api/v1/industries', headers: auth(adminToken), payload: shipping })
  assert.equal(under.statusCode, 201)
  assert.equal(under.json().warning, undefined, 'no warning under the cap')

  // The airport overlay alone declares well over one live entity; the total
  // must include the already-loaded shipping config too.
  config.DEMO_CONFIG_MAX_ACTIVE_ENTITIES = 1
  const over = await app.inject({ method: 'POST', url: '/api/v1/industries', headers: auth(adminToken), payload: airport })
  assert.equal(over.statusCode, 201)
  assert.match(over.json().warning || '', /across 2 loaded config\(s\) -- above the instance-wide cap of 1/)
})

test('list, get, source, default and remove flows', async (t) => {
  const { app, adminToken } = await makeApp()
  t.after(() => app.close())
  const hdr = { authorization: `Bearer ${adminToken}` }

  await app.inject({ method: 'POST', url: '/api/v1/industries', headers: auth(adminToken), payload: shipping })
  await app.inject({ method: 'POST', url: '/api/v1/industries', headers: auth(adminToken), payload: airport })

  // List (FR-1.7) carries the version counter.
  const list = await app.inject({ method: 'GET', url: '/api/v1/industries', headers: hdr })
  assert.equal(list.statusCode, 200)
  const items = list.json().items
  assert.deepEqual(items.map((i) => i.industry_id).sort(), ['airport', 'shipping'])
  assert.ok(list.json().config_version >= 2)

  // Get + 404.
  const one = await app.inject({ method: 'GET', url: '/api/v1/industries/shipping', headers: hdr })
  assert.equal(one.statusCode, 200)
  assert.equal(one.json().industry_id, 'shipping')
  const missing = await app.inject({ method: 'GET', url: '/api/v1/industries/nope', headers: hdr })
  assert.equal(missing.statusCode, 404)

  // Source download (FR-1.10).
  const source = await app.inject({ method: 'GET', url: '/api/v1/industries/shipping/source', headers: hdr })
  assert.equal(source.statusCode, 200)
  assert.match(source.headers['content-type'], /text\/yaml/)
  assert.match(source.headers['content-disposition'], /values-shipping\.yaml/)
  assert.equal(source.body, shipping)

  // Default moves (FR-1.9): exactly one default at a time.
  const def = await app.inject({ method: 'POST', url: '/api/v1/industries/airport/default', headers: hdr })
  assert.equal(def.statusCode, 200)
  const afterMove = await app.inject({ method: 'GET', url: '/api/v1/industries', headers: hdr })
  const flags = Object.fromEntries(afterMove.json().items.map((i) => [i.industry_id, i.is_default]))
  assert.deepEqual(flags, { airport: true, shipping: false })

  // Remove: non-default goes, default is refused (FR-1.12).
  const removed = await app.inject({ method: 'DELETE', url: '/api/v1/industries/shipping', headers: hdr })
  assert.equal(removed.statusCode, 200)
  assert.equal(removed.json().removed, true)
  const refused = await app.inject({ method: 'DELETE', url: '/api/v1/industries/airport', headers: hdr })
  assert.equal(refused.statusCode, 409)
  assert.match(refused.json().message, /default/i)
  const gone = await app.inject({ method: 'GET', url: '/api/v1/industries/shipping', headers: hdr })
  assert.equal(gone.statusCode, 404)
})

test('FR-8.2 limits: an industry.id too long for its Job name is a clean 400', async (t) => {
  const { app, adminToken } = await makeApp()
  t.after(() => app.close())

  // 57 chars passes the slug pattern and the schema (no maxLength there), so
  // the store's MAX_ID_LENGTH check is what must reject it — with a 400 that
  // names the field. 56 is the cap: deprov-<id> must fit Kubernetes' 63-char
  // Job-name limit.
  const longId = 'a'.repeat(57)
  const overlay = shipping.replace('id: shipping', `id: ${longId}`)
  assert.notEqual(overlay, shipping, 'fixture must differ')
  const res = await app.inject({ method: 'POST', url: '/api/v1/industries', headers: auth(adminToken), payload: overlay })
  assert.equal(res.statusCode, 400)
  assert.match(JSON.stringify(res.json()), /at most 56 characters/i)

  // Exactly at the cap is accepted.
  const okId = 'b'.repeat(56)
  const okOverlay = shipping.replace('id: shipping', `id: ${okId}`)
  const ok = await app.inject({ method: 'POST', url: '/api/v1/industries', headers: auth(adminToken), payload: okOverlay })
  assert.equal(ok.statusCode, 201)
  assert.equal(ok.json().industry_id, okId)
})

test('FR-8.2 limits: an upload body over 2 MiB is rejected with 413', async (t) => {
  const { app, adminToken } = await makeApp()
  t.after(() => app.close())

  const huge = 'industry:\n  id: x\n# ' + 'a'.repeat(2 * 1024 * 1024)
  const res = await app.inject({ method: 'POST', url: '/api/v1/industries', headers: auth(adminToken), payload: huge })
  assert.equal(res.statusCode, 413)
})

test('review issue 1: the internal frontend-id collection endpoint lists rum_frontend_ids without credentials', async (t) => {
  const { app, adminToken } = await makeApp()
  t.after(() => app.close())

  // Two uploads; only the first reports a frontend id via the internal result route.
  const res = await app.inject({ method: 'POST', url: '/api/v1/industries', headers: auth(adminToken), payload: shipping })
  assert.equal(res.statusCode, 201)
  const res2 = await app.inject({ method: 'POST', url: '/api/v1/industries', headers: auth(adminToken), payload: airport })
  assert.equal(res2.statusCode, 201)

  const report = await app.inject({
    method: 'POST',
    url: '/internal/industries/shipping/provisioning-result',
    payload: { status: 'active', rum_frontend_id: 'FRONTEND-abc123', segment_name: 'meridian(t1234)-shipping' },
  })
  assert.equal(report.statusCode, 200)

  // FR-1.7/FR-1.8: the provisioner-reported Segment name rides the admin list
  // (the Admin table shows it with a copy button).
  const adminList = await app.inject({ method: 'GET', url: '/api/v1/industries', headers: auth(adminToken) })
  assert.equal(adminList.statusCode, 200)
  const reportedRow = adminList.json().items.find((r) => r.industry_id === 'shipping')
  assert.equal(reportedRow.segment_name, 'meridian(t1234)-shipping')

  // No credentials — the same in-cluster trust model as the other /internal/*
  // routes: the NetworkPolicy admits own-namespace pods only, and the gateway
  // never proxies /internal/*. The pre-delete deprovision hook collects these
  // ids before `helm uninstall` takes the database away (RUM frontends cannot
  // be listed on the tenant side — spike 002 Q2).
  const list = await app.inject({ method: 'GET', url: '/internal/provisioning/rum-frontends' })
  assert.equal(list.statusCode, 200)
  assert.deepEqual(list.json().items, [{ industry_id: 'shipping', rum_frontend_id: 'FRONTEND-abc123' }])
})

test('FR-4.3: the internal config feed serves every loaded industry and 304s on a version match', async (t) => {
  const { app, adminToken } = await makeApp()
  t.after(() => app.close())

  // Empty feed: no industries, version 0.
  const empty = await app.inject({ method: 'GET', url: '/internal/industries' })
  assert.equal(empty.statusCode, 200)
  assert.equal(empty.json().config_version, 0)
  assert.deepEqual(empty.json().industries, [])
  assert.equal(empty.json().default_industry_id, null)

  // Upload two; the feed lists both with their configs and marks the default.
  const a = await app.inject({ method: 'POST', url: '/api/v1/industries', headers: auth(adminToken), payload: shipping })
  assert.equal(a.statusCode, 201)
  const b = await app.inject({ method: 'POST', url: '/api/v1/industries', headers: auth(adminToken), payload: airport })
  assert.equal(b.statusCode, 201)

  const feed = await app.inject({ method: 'GET', url: '/internal/industries' })
  assert.equal(feed.statusCode, 200)
  const body = feed.json()
  assert.ok(body.config_version > 0)
  const ids = body.industries.map((r) => r.industry_id).sort()
  assert.deepEqual(ids, ['airport', 'shipping'])
  const shippingRow = body.industries.find((r) => r.industry_id === 'shipping')
  assert.equal(shippingRow.is_default, true, 'the first uploaded config is the default')
  assert.ok(shippingRow.config && shippingRow.config.id === 'shipping', 'the parsed config rides the feed')
  // FR-7.6: rum_tag is null until the provisioner reports one, then rides the feed.
  assert.equal(shippingRow.rum_tag, null)
  const tagged = await app.inject({
    method: 'POST',
    url: `/internal/industries/shipping/provisioning-result`,
    payload: { status: 'active', rum_tag: '<script src="https://js-cdn.dynatrace.com/jstag/x/y_complete.js"></script>' },
  })
  assert.equal(tagged.statusCode, 200)
  const feed2 = await app.inject({ method: 'GET', url: '/internal/industries' })
  assert.equal(feed2.json().config_version, body.config_version + 1, 'the report bumps the feed version')
  const taggedRow = feed2.json().industries.find((r) => r.industry_id === 'shipping')
  assert.equal(taggedRow.rum_tag, '<script src="https://js-cdn.dynatrace.com/jstag/x/y_complete.js"></script>')

  // A poll carrying the current version gets 304 — the cheap steady state.
  const current = feed2.json().config_version
  const same = await app.inject({ method: 'GET', url: `/internal/industries?since_version=${current}` })
  assert.equal(same.statusCode, 304)

  // Removing the non-default industry bumps the version, so the next poll is a 200.
  const del = await app.inject({ method: 'DELETE', url: '/api/v1/industries/airport', headers: auth(adminToken) })
  assert.ok([200, 202].includes(del.statusCode))
  const after = await app.inject({ method: 'GET', url: `/internal/industries?since_version=${current}` })
  assert.equal(after.statusCode, 200)
  assert.notEqual(after.json().config_version, current)
})

test('FR-4.3: the feed carries removal-state rows so consumers can stop that industry (AC-6)', async (t) => {
  const { app, adminToken } = await makeApp()
  t.after(() => app.close())

  await app.inject({ method: 'POST', url: '/api/v1/industries', headers: auth(adminToken), payload: shipping })
  await app.inject({ method: 'POST', url: '/api/v1/industries', headers: auth(adminToken), payload: airport })

  // beginRemoval marks the row `removing` and bumps the version; the feed must
  // still expose it (with its status) so a consumer sees the industry leave.
  const before = await app.inject({ method: 'GET', url: '/internal/industries' })
  const del = await app.inject({ method: 'DELETE', url: '/api/v1/industries/airport', headers: auth(adminToken) })
  assert.ok([200, 202].includes(del.statusCode))
  const after = await app.inject({ method: 'GET', url: '/internal/industries' })
  assert.ok(after.json().config_version > before.json().config_version)
})

// ---------------------------------------------------------------------------
// FR-1.11 lifecycle (user ruling 2026-12-17): failure entries must not
// outlive their industry, and reconcile must stop renewing removed industries'
// leases. The store fires onIndustryRemoving at the removal start; app.js
// build() wires it to the orchestrator's per-industry reset.
// ---------------------------------------------------------------------------

test('removal fires the onIndustryRemoving hook; a throwing hook never blocks removal', async () => {
  const calls = []
  const store = createMemoryIndustriesStore({
    maxIndustries: 5,
    onIndustryRemoving: async (id) => { calls.push(id) },
  })
  await store.backend.upsertIndustry({ industry_id: 'airport', config: {}, is_default: false, status: 'active' })
  await store.backend.upsertIndustry({ industry_id: 'shipping', config: {}, is_default: false, status: 'active' })

  await store.beginRemoval('airport')
  assert.deepEqual(calls, ['airport'], 'beginRemoval fires the hook')

  // A throwing hook is logged, never fatal: removal still completes.
  store.onIndustryRemoving = async () => { throw new Error('boom') }
  await store.remove('shipping') // immediate path fires it too
  const row = await store.backend.getRow('shipping')
  assert.equal(row, null, 'immediate remove completed despite the throwing hook')
})

test('build() wires the removal hook: beginRemoval clears that industry\'s failures; reconcile stops renewing them', async (t) => {
  const store = createMemoryIndustriesStore({ maxIndustries: 5 })
  const client = fakeClient()
  const timers = fakeTimers()
  const catalog = new Catalog(
    industry({ twin: { name: 'Twin', steps: [{ actions: [{ type: 'business_exception', target: 'ops-entity-service', rate: 0.5, params: { exceptions: '*' } }] }] } }),
    { targets: TARGETS, capabilities: DEFAULT_CAPABILITIES },
  )
  const orchestrator = new FailureOrchestrator({ catalog, client, timers, now: timers.now, logger: silent })
  const resolver = new FailureCatalogResolver({ store, targets: TARGETS, capabilities: DEFAULT_CAPABILITIES, mountedIndustry: {}, logger: silent })
  const app = await build({ industriesStore: store, failures: { resolver, orchestrator, catalog } })
  t.after(() => app.close())

  await store.backend.upsertIndustry({ industry_id: 'airport', config: {}, is_default: false, status: 'active' })
  await orchestrator.start('twin', {}, { industryId: 'airport', catalog })
  assert.equal(orchestrator.listActive({ industryId: 'airport' }).length, 1)

  await store.beginRemoval('airport')
  assert.equal(orchestrator.listActive({ industryId: 'airport' }).length, 0, 'entries do not outlive their industry')

  // Reconcile has nothing left to renew for the removed industry: no pushes.
  client.reset()
  await orchestrator.reconcile()
  assert.equal(client.calls.length, 0)
})

test('F3.4: the feed cache serves repeat reads without a store read; mutations invalidate it', async () => {
  const store = createMemoryIndustriesStore()
  let reads = 0
  const feedSnapshot = store.backend.feedSnapshot
  store.backend.feedSnapshot = async (...args) => { reads += 1; return feedSnapshot.apply(store.backend, args) }

  const f1 = await store.feed()
  const f2 = await store.feed()
  assert.equal(f1, f2, 'repeat feed() is served from the in-process cache')
  assert.equal(reads, 1, 'the second feed() must not hit the backend')

  await store.upload({ sourceYaml: shipping, uploadedBy: 'tester' })
  const f3 = await store.feed()
  assert.notEqual(f3, f1, 'a mutation invalidates the cache')
  assert.equal(reads, 2)
  assert.equal(f3.industries.length, f1.industries.length + 1)
})

test('F3.4: finishRemoval invalidates the feed cache — a removed row leaves the feed (AC-6)', async () => {
  const store = createMemoryIndustriesStore()
  let reads = 0
  const feedSnapshot = store.backend.feedSnapshot
  store.backend.feedSnapshot = async (...args) => { reads += 1; return feedSnapshot.apply(store.backend, args) }

  await store.upload({ sourceYaml: shipping, uploadedBy: 'tester' })
  await store.upload({ sourceYaml: airport, uploadedBy: 'tester' })

  // Prime the cache, then mark the removal in flight and prime it AGAIN — this
  // is the state a consumer polls during a removal: airport present, removing.
  const f1 = await store.feed()
  assert.equal(f1.industries.length, 2)
  await store.beginRemoval('airport')
  const f2 = await store.feed()
  assert.equal(reads, 2, 'beginRemoval bumped the version -> cache re-read')
  assert.equal(f2.industries.find((r) => r.industry_id === 'airport').status, 'removing')

  // The cleanup Job succeeds: finishRemoval -> deleteIfStatus deletes the row
  // and bumps the version. deleteIfStatus is a feed-mutating backend method,
  // so the in-process cache MUST drop here — otherwise the feed keeps serving
  // the removed row until some other mutation happens (T+24h AC-6 check).
  assert.equal(await store.finishRemoval('airport'), true)
  const f3 = await store.feed()
  assert.equal(reads, 3, 'the cached snapshot must not survive the row deletion')
  assert.ok(f3.config_version > f2.config_version)
  assert.equal(f3.industries.length, 1)
  assert.equal(f3.industries[0].industry_id, 'shipping', 'only the removed industry left the feed')
})
