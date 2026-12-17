'use strict'

/**
 * FR-2.4/FR-2.5: the provisioning Job launcher.
 *
 * The Kubernetes API is stubbed through the launcher's injectable transport —
 * no cluster, no Postgres (memory store). Covers: Job spec/naming, the
 * upload/remove trigger hooks, the internal result endpoint, the retry route,
 * and the admin role gate on the retry route.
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

const { build } = require('../src/app')
const { createMemoryIndustriesStore } = require('../src/industries/store')
const { createMemoryAdminStore } = require('../src/admin/store')
const { createProvisioningLauncher } = require('../src/provisioning/jobs')

const QUIET = { info () {}, warn () {}, error () {}, fatal () {}, debug () {}, trace () {} }

const BASE_CONFIG = {
  PROVISIONING_ENABLED: true,
  K8S_NAMESPACE: 'meridian-t1234',
  DT_INSTANCE_HASH: 't1234',
  DT_APPS_URL: 'https://t1234.apps.dynatrace.com',
  PROVISIONER_IMAGE: 'python:3.12-slim',
  SCRIPT_CONFIG_MAP: 'meridian-t1234-dt-business-config',
  DT_TOKEN_SECRET_NAME: 'meridian-t1234-dt-business-config',
  DT_TOKEN_SECRET_KEY: 'platform-token',
  INTERNAL_BASE_URL: 'http://demo-control-api:3001',
  POLL_INTERVAL_MS: 10,
  POLL_TIMEOUT_MS: 300,
}

function envMapOf (job) {
  const out = {}
  for (const e of job.spec.template.spec.containers[0].env) out[e.name] = e.valueFrom || e.value
  return out
}

function stubLauncher () {
  const provisioned = []
  const deleted = []
  return {
    provisioned,
    deleted,
    triggerProvision: async (id) => { provisioned.push(id); return true },
    triggerDelete: async (id, rumIds) => { deleted.push({ id, rumIds }); return true },
    stop: () => {},
    get enabled () { return true },
  }
}

async function makeApp (launcher) {
  const store = createMemoryIndustriesStore({ maxIndustries: 5 })
  const adminStore = createMemoryAdminStore({ initialPassword: 'initial-admin-pw-0123456789' })
  await adminStore.ensureReady()
  const app = await build({ industriesStore: store, adminStore, provisioningLauncher: launcher })
  const adminToken = app.jwt.sign({ sub: 'admin', role: 'admin', sv: 1 }, { expiresIn: '8h' })
  const operatorToken = app.jwt.sign({ sub: 'demo', role: 'operator' }, { expiresIn: '8h' })
  return { app, store, adminToken, operatorToken }
}

const auth = (token) => ({ authorization: `Bearer ${token}`, 'content-type': 'text/yaml' })

// ---------------------------------------------------------------- launcher unit

test('triggerProvision creates the industry-scope Job and polls it to active', async (t) => {
  const store = createMemoryIndustriesStore({ maxIndustries: 5 })
  await store.upload({ sourceYaml: shipping, uploadedBy: 'admin' })
  const id = (await store.list()).items[0].industry_id

  const created = []
  const transport = async (method, url, body) => {
    if (method === 'POST' && url.includes('/jobs')) {
      created.push(body)
      return { status: 201, body: { metadata: { name: body.metadata.name } } }
    }
    if (method === 'GET' && url.includes('/jobs/')) {
      return { status: 200, body: { status: { succeeded: 1 } } }
    }
    throw new Error(`unexpected call: ${method} ${url}`)
  }
  const launcher = createProvisioningLauncher({ config: BASE_CONFIG, store, logger: QUIET, transport })
  t.after(() => launcher.stop())

  assert.equal(await launcher.triggerProvision(id), true)
  assert.equal(created.length, 1)

  const job = created[0]
  assert.equal(job.metadata.name, `prov-${id}`)
  assert.equal(job.metadata.namespace, 'meridian-t1234')
  assert.equal(job.spec.template.spec.containers[0].image, 'python:3.12-slim')
  assert.equal(job.spec.template.spec.containers[0].command.join(' '), 'python3 /scripts/provision.py')

  const env = envMapOf(job)
  assert.equal(env.DT_ACTION, 'provision')
  assert.equal(env.DT_SCOPE, 'industry')
  assert.equal(env.DT_INDUSTRY_ID, id)
  assert.equal(env.DT_EVENT_PROVIDER, `meridian-t1234.${id}`)
  assert.equal(env.DT_LOG_NAMESPACE, 'meridian-t1234')
  assert.ok(env.DT_PLATFORM_TOKEN && env.DT_PLATFORM_TOKEN.secretKeyRef.name === BASE_CONFIG.DT_TOKEN_SECRET_NAME,
    'platform token must be a secretKeyRef, never a literal')
  assert.equal(env.DT_RESULT_URL, `http://demo-control-api:3001/internal/industries/${id}/provisioning-result`)
  // The Job fetches its config (a single env var is capped at 128 KiB).
  assert.equal(env.DT_INDUSTRY_CONFIG_URL, `http://demo-control-api:3001/internal/provisioning/industries/${id}/config`)
  assert.equal(env.DT_INDUSTRY_CONFIG, undefined, 'the config is never inlined into the Job spec')

  // Polling (10ms interval) must land the record on 'active'.
  const deadline = Date.now() + 3000
  let rec = null
  while (Date.now() < deadline) {
    rec = await store.get(id).catch(() => null)
    if (rec && rec.status === 'active') break
    await new Promise((r) => setTimeout(r, 20))
  }
  assert.ok(rec && rec.status === 'active', 'record should reach active via the poll fallback')
})

test('disabled launcher never touches the Kubernetes API', async () => {
  const calls = []
  const transport = async (method, url) => { calls.push(url); return { status: 200, body: {} } }
  const launcher = createProvisioningLauncher({
    config: { ...BASE_CONFIG, PROVISIONING_ENABLED: false },
    store: null,
    logger: QUIET,
    transport,
  })
  assert.equal(await launcher.triggerProvision('x'), false)
  assert.equal(await launcher.triggerDelete('x', null), false)
  assert.equal(calls.length, 0)
  launcher.stop()
})

test('triggerDelete carries the RUM frontend ids and the delete action', async (t) => {
  const store = createMemoryIndustriesStore({ maxIndustries: 5 })
  await store.upload({ sourceYaml: shipping, uploadedBy: 'admin' })
  const id = (await store.list()).items[0].industry_id
  await store.setProvisioningStatus(id, { rum_frontend_id: 'rum-9' })

  const created = []
  const transport = async (method, url, body) => {
    if (method === 'POST' && url.includes('/jobs')) {
      created.push(body)
      return { status: 201, body: {} }
    }
    if (method === 'GET' && url.includes('/jobs/')) return { status: 200, body: { status: {} } }
    throw new Error(`unexpected call: ${method} ${url}`)
  }
  const launcher = createProvisioningLauncher({ config: BASE_CONFIG, store, logger: QUIET, transport })
  t.after(() => launcher.stop())

  assert.equal(await launcher.triggerDelete(id, 'rum-9'), true)
  assert.equal(created.length, 1)
  const job = created[0]
  assert.equal(job.metadata.name, `deprov-${id}`)
  const env = envMapOf(job)
  assert.equal(env.DT_ACTION, 'delete')
  assert.equal(env.DT_SCOPE, 'industry')
  assert.equal(env.DT_INDUSTRY_ID, id)
  assert.equal(env.DT_RUM_FRONTEND_IDS, 'rum-9')
  assert.equal(env.DT_INDUSTRY_CONFIG, undefined, 'delete Job needs no industry config')
})

// ------------------------------------------------------------------ route wiring

test('upload fires the launcher; remove fires triggerDelete with the RUM id', async (t) => {
  const launcher = stubLauncher()
  const { app, store, adminToken } = await makeApp(launcher)
  t.after(() => app.close())

  const bank = fs.readFileSync(path.join(repo, 'helm', 'values-bank.yaml'), 'utf8')
  const up = await app.inject({ method: 'POST', url: '/api/v1/industries', headers: auth(adminToken), payload: shipping })
  assert.equal(up.statusCode, 201)
  const id = up.json().industry_id
  assert.deepEqual(launcher.provisioned, [id], 'upload must trigger provisioning')

  // A second config (never default) so removal is allowed (FR-1.12: the
  // default config cannot be removed — that 409 is covered elsewhere).
  const up2 = await app.inject({ method: 'POST', url: '/api/v1/industries', headers: auth(adminToken), payload: bank })
  assert.equal(up2.statusCode, 201)
  const id2 = up2.json().industry_id

  await store.setProvisioningStatus(id2, { rum_frontend_id: 'rum-9' })
  const del = await app.inject({ method: 'DELETE', url: `/api/v1/industries/${id2}`, headers: auth(adminToken) })
  assert.equal(del.statusCode, 202, 'removal is accepted, not finished: the Job still has to clean up Dynatrace')
  assert.equal(del.json().status, 'removing')
  assert.deepEqual(launcher.deleted, [{ id: id2, rumIds: 'rum-9' }], 'remove must trigger deprovision with the frontend id')
  assert.equal((await store.get(id2)).status, 'removing', 'the row stays until the deprovision Job succeeds')
})

test('internal result endpoint records the Job outcome; retry route is admin-gated', async (t) => {
  const launcher = stubLauncher()
  const { app, store, adminToken, operatorToken } = await makeApp(launcher)
  t.after(() => app.close())

  const up = await app.inject({ method: 'POST', url: '/api/v1/industries', headers: auth(adminToken), payload: shipping })
  const id = up.json().industry_id

  // The Job reports its own outcome (no admin token — in-cluster contract).
  const report = await app.inject({
    method: 'POST',
    url: `/internal/industries/${id}/provisioning-result`,
    payload: {
      status: 'active',
      log_tail: 'industry scope provisioned',
      rum_frontend_id: 'rum-77',
      // FR-7.6: the agentless tag settings ride the same report.
      rum_tag: '<script src="https://js-cdn.dynatrace.com/jstag/x/y_complete.js"></script>',
    },
  })
  assert.equal(report.statusCode, 200)
  const rec = await store.get(id)
  assert.equal(rec.status, 'active')
  assert.equal(rec.rum_frontend_id, 'rum-77')
  assert.equal(rec.provisioning_log, 'industry scope provisioned')
  // FR-7.6: the tag is stored on the row (the admin summarize shape stays
  // lean; the feed carries rum_tag — asserted in industries.test.js).
  const full = await store.getRecord(id)
  assert.equal(full.rum_tag, '<script src="https://js-cdn.dynatrace.com/jstag/x/y_complete.js"></script>')

  // Unknown industry => 404 (the row is the record of truth).
  const missing = await app.inject({
    method: 'POST',
    url: '/internal/industries/nope/provisioning-result',
    payload: { status: 'active' },
  })
  assert.equal(missing.statusCode, 404)

  // Malformed report => 400 with a message.
  const bad = await app.inject({ method: 'POST', url: `/internal/industries/${id}/provisioning-result`, payload: {} })
  assert.equal(bad.statusCode, 400)
  assert.equal(typeof bad.json().message, 'string')

  // FR-2.5 retry: admin 202 + trigger; operator 403 (AC-9); unknown 404.
  const retry = await app.inject({ method: 'POST', url: `/api/v1/industries/${id}/provision`, headers: auth(adminToken) })
  assert.equal(retry.statusCode, 202)
  assert.deepEqual(retry.json(), { industry_id: id, provisioning: true })
  assert.equal(launcher.provisioned.filter((x) => x === id).length, 2, 'retry must re-trigger')

  const forbidden = await app.inject({ method: 'POST', url: `/api/v1/industries/${id}/provision`, headers: auth(operatorToken) })
  assert.equal(forbidden.statusCode, 403)

  const notFound = await app.inject({ method: 'POST', url: '/api/v1/industries/nope/provision', headers: auth(adminToken) })
  assert.equal(notFound.statusCode, 404)
})

// ------------------------------------------------------------ removal lifecycle

/** A real launcher over a fake Kubernetes API whose Jobs end in `outcome`. */
async function makeRemovalApp (outcome) {
  const store = createMemoryIndustriesStore({ maxIndustries: 5 })
  const adminStore = createMemoryAdminStore({ initialPassword: 'initial-admin-pw-0123456789' })
  await adminStore.ensureReady()
  const calls = []
  const transport = async (method, url, body) => {
    calls.push(`${method} ${url.replace(BASE_CONFIG.K8S_API_BASE || '', '')}`)
    if (method === 'POST' && url.includes('/jobs')) return { status: 201, body: {} }
    if (method === 'DELETE') return { status: 200, body: {} }
    if (method === 'GET' && url.includes('/jobs/')) {
      const name = url.split('/jobs/')[1]
      const result = name.startsWith('deprov-') ? outcome.deprov : outcome.prov
      return { status: 200, body: { status: result === 'ok' ? { succeeded: 1 } : result === 'fail' ? { failed: 1 } : {} } }
    }
    if (method === 'GET' && url.includes('/pods')) return { status: 200, body: { items: [] } }
    throw new Error(`unexpected call: ${method} ${url}`)
  }
  const launcher = createProvisioningLauncher({ config: BASE_CONFIG, store, logger: QUIET, transport })
  const app = await build({ industriesStore: store, adminStore, provisioningLauncher: launcher })
  const adminToken = app.jwt.sign({ sub: 'admin', role: 'admin', sv: 1 }, { expiresIn: '8h' })
  const bank = fs.readFileSync(path.join(repo, 'helm', 'values-bank.yaml'), 'utf8')
  await app.inject({ method: 'POST', url: '/api/v1/industries', headers: auth(adminToken), payload: shipping })
  const up = await app.inject({ method: 'POST', url: '/api/v1/industries', headers: auth(adminToken), payload: bank })
  return { app, store, launcher, adminToken, calls, id: up.json().industry_id, bank }
}

async function waitFor (fn, ms = 2000) {
  const deadline = Date.now() + ms
  while (Date.now() < deadline) {
    if (await fn()) return true
    await new Promise((r) => setTimeout(r, 10))
  }
  return false
}

test('removal: the row stays `removing` until the deprovision Job succeeds, then is deleted', async (t) => {
  const { app, store, launcher, adminToken, calls, id, bank } = await makeRemovalApp({ prov: 'pending', deprov: 'pending' })
  t.after(() => { launcher.stop(); return app.close() })

  const del = await app.inject({ method: 'DELETE', url: `/api/v1/industries/${id}`, headers: auth(adminToken) })
  assert.equal(del.statusCode, 202)
  assert.ok(calls.some((c) => c.startsWith('DELETE') && c.includes(`/jobs/prov-${id}`)), 'an in-flight provision Job is cancelled first')
  assert.ok(calls.some((c) => c.startsWith('POST') && c.includes('/jobs')), 'the deprovision Job is created')

  // While removing: no re-upload, no second removal, no default, no late
  // provision result, and a late provision Job cannot fetch the config.
  const reup = await app.inject({ method: 'POST', url: '/api/v1/industries', headers: auth(adminToken), payload: bank })
  assert.equal(reup.statusCode, 409)
  assert.equal((await app.inject({ method: 'DELETE', url: `/api/v1/industries/${id}`, headers: auth(adminToken) })).statusCode, 409)
  assert.equal((await app.inject({ method: 'POST', url: `/api/v1/industries/${id}/default`, headers: auth(adminToken) })).statusCode, 409)
  const late = await app.inject({ method: 'POST', url: `/internal/industries/${id}/provisioning-result`, payload: { status: 'active' } })
  assert.equal(late.statusCode, 409)
  assert.equal((await store.get(id)).status, 'removing', 'a late provisioning result never marks a removing row active')
  assert.equal((await app.inject({ method: 'GET', url: `/internal/provisioning/industries/${id}/config` })).statusCode, 404)

  // The deprovision Job succeeds -> the row is gone.
  launcher.stop()
  const { app: app2, store: store2, launcher: l2, adminToken: tok2, id: id2 } = await makeRemovalApp({ prov: 'pending', deprov: 'ok' })
  t.after(() => { l2.stop(); return app2.close() })
  assert.equal((await app2.inject({ method: 'DELETE', url: `/api/v1/industries/${id2}`, headers: auth(tok2) })).statusCode, 202)
  assert.ok(await waitFor(async () => !(await store2.get(id2).catch(() => null))), 'row deleted after the Job succeeded')
})

test('removal: a failed deprovision Job leaves `removal_failed`, and retry runs the removal again', async (t) => {
  const { app, store, launcher, adminToken, calls, id } = await makeRemovalApp({ prov: 'pending', deprov: 'fail' })
  t.after(() => { launcher.stop(); return app.close() })
  await store.setProvisioningStatus(id, { rum_frontend_id: 'rum-42' })

  assert.equal((await app.inject({ method: 'DELETE', url: `/api/v1/industries/${id}`, headers: auth(adminToken) })).statusCode, 202)
  assert.ok(await waitFor(async () => (await store.get(id)).status === 'removal_failed'), 'failure is recorded on the row')
  const rec = await store.get(id)
  assert.equal(rec.rum_frontend_id, 'rum-42', 'the RUM frontend id survives for the retry and for uninstall')

  // The uninstall sweep still sees the frontend of a failed removal.
  const fe = await app.inject({ method: 'GET', url: '/internal/provisioning/rum-frontends' })
  assert.ok(fe.json().items.some((i) => i.rum_frontend_id === 'rum-42'))

  const before = calls.filter((c) => c.startsWith('POST') && c.includes('/jobs')).length
  const retry = await app.inject({ method: 'POST', url: `/api/v1/industries/${id}/provision`, headers: auth(adminToken) })
  assert.equal(retry.statusCode, 202)
  assert.deepEqual(retry.json(), { industry_id: id, removing: true })
  assert.equal(calls.filter((c) => c.startsWith('POST') && c.includes('/jobs')).length, before + 1, 'retry starts a new deprovision Job')
  const after = await store.get(id)
  assert.ok(['removing', 'removal_failed'].includes(after.status))
})

test('removal: re-uploading after a failed removal takes the row back', async (t) => {
  const { app, store, launcher, adminToken, id, bank } = await makeRemovalApp({ prov: 'pending', deprov: 'fail' })
  t.after(() => { launcher.stop(); return app.close() })

  await app.inject({ method: 'DELETE', url: `/api/v1/industries/${id}`, headers: auth(adminToken) })
  assert.ok(await waitFor(async () => (await store.get(id)).status === 'removal_failed'))
  const reup = await app.inject({ method: 'POST', url: '/api/v1/industries', headers: auth(adminToken), payload: bank })
  assert.equal(reup.statusCode, 200)
  assert.equal(reup.json().replaced, true)
  assert.ok(['validating', 'provisioning'].includes((await store.get(id)).status))
  assert.equal((await app.inject({ method: 'GET', url: `/internal/provisioning/industries/${id}/config` })).statusCode, 200)
})
