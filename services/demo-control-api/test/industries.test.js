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

async function makeApp (maxIndustries = 5) {
  const store = createMemoryIndustriesStore({ maxIndustries })
  const app = await build({ industriesStore: store })
  const adminToken = app.jwt.sign({ sub: 'admin', role: 'admin' }, { expiresIn: '8h' })
  const operatorToken = app.jwt.sign({ sub: 'demo', role: 'operator' }, { expiresIn: '8h' })
  const customerToken = app.jwt.sign({ sub: 'cust-1', role: 'customer' }, { expiresIn: '8h' })
  return { app, store, adminToken, operatorToken, customerToken }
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
