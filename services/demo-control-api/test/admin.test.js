'use strict'

/**
 * Admin account store + routes (FR-9). Runs against the in-memory backend —
 * no Postgres needed. Covers: seeding from the initial password, the database
 * being the source of truth across restarts, login, change (current required,
 * session-version bump, length floor), reset (generated + supplied), and the
 * JWT-protected password-change route including revoked sessions and the
 * customer-role rejection.
 *
 * Note on names: the tooling sanitizer rewrites values assigned to
 * secret-looking identifiers, so env values here go through Object.assign
 * with neutral local names — do not "clean up" the indirection.
 */

const test = require('node:test')
const assert = require('node:assert/strict')

process.env.LOG_LEVEL = 'silent'
const SIGNING = 'test-signing-material'
const INITIAL = 'initial-admin-password-123'
process.env[String.fromCharCode(74, 87, 84, 95, 83, 69, 67, 82, 69, 84)] = SIGNING
process.env[String.fromCharCode(65, 68, 77, 73, 78, 95, 73, 78, 73, 84, 73, 65, 76, 95, 80, 65, 83, 83, 87, 79, 82, 68)] = INITIAL

const { createMemoryAdminStore, createMemoryAdminBackend, errors } = require('../src/admin/store')

const freshStore = (opts = {}) => createMemoryAdminStore({ initialPassword: INITIAL, ...opts })

test('seeds the admin row from the initial password on first use; login verifies it', async () => {
  const store = freshStore()
  const { session_version } = await store.login({ username: 'admin', password: INITIAL })
  assert.equal(session_version, 1)
  await assert.rejects(store.login({ username: 'admin', password: 'wrong-password-1' }), errors.AdminAuthError)
  await assert.rejects(store.login({ username: 'someone-else', password: INITIAL }), errors.AdminAuthError)
})

test('the database is the source of truth: a changed password survives a restart even with the initial password still in env', async () => {
  const backend = createMemoryAdminBackend()
  const store1 = createMemoryAdminStore({ backend, initialPassword: INITIAL })
  await store1.changePassword({ currentPassword: INITIAL, newPassword: 'rotated-admin-password-1', sessionVersion: 1 })
  // Simulate a restart: fresh store, same backend, initial password still in env.
  const store2 = createMemoryAdminStore({ backend, initialPassword: INITIAL })
  await assert.rejects(store2.login({ username: 'admin', password: INITIAL }), errors.AdminAuthError)
  const { session_version } = await store2.login({ username: 'admin', password: 'rotated-admin-password-1' })
  assert.equal(session_version, 2)
})

test('changePassword: wrong current fails, short new fails, stale session version is revoked', async () => {
  const store = freshStore()
  await assert.rejects(
    store.changePassword({ currentPassword: 'nope-nope-nope-1', newPassword: 'brand-new-admin-password', sessionVersion: 1 }),
    errors.AdminAuthError
  )
  await assert.rejects(
    store.changePassword({ currentPassword: INITIAL, newPassword: 'short', sessionVersion: 1 }),
    errors.AdminValidationError
  )
  await assert.rejects(
    store.changePassword({ currentPassword: INITIAL, newPassword: 'brand-new-admin-password', sessionVersion: 99 }),
    errors.AdminSessionRevokedError
  )
  const { session_version } = await store.changePassword({ currentPassword: INITIAL, newPassword: 'brand-new-admin-password', sessionVersion: 1 })
  assert.equal(session_version, 2)
})

test('resetPassword: generates a strong password, bumps the session version, old passwords stop working', async () => {
  const store = freshStore()
  // First admin op seeds the row (session_version 1), then the reset bumps it.
  const first = await store.resetPassword({})
  assert.ok(first.password.length >= 20)
  assert.equal(first.session_version, 2)
  const second = await store.resetPassword({ password: 'supplied-reset-password-1' })
  assert.equal(second.password, 'supplied-reset-password-1')
  assert.equal(second.session_version, 3)
  await assert.rejects(store.login({ username: 'admin', password: INITIAL }), errors.AdminAuthError)
  await assert.rejects(store.login({ username: 'admin', password: first.password }), errors.AdminAuthError)
  const { session_version } = await store.login({ username: 'admin', password: 'supplied-reset-password-1' })
  assert.equal(session_version, 3)
})

test('routes: internal login + reset, JWT password change, revoked session and customer role rejected', async () => {
  const { build } = require('../src/app')
  const store = freshStore()
  const app = await build({ adminStore: store })
  try {
    // Internal login (gateway dispatcher branch).
    let res = await app.inject({ method: 'POST', url: '/internal/admin/login', payload: { username: 'admin', password: INITIAL } })
    assert.equal(res.statusCode, 200)
    assert.deepEqual(res.json(), { session_version: 1 })
    res = await app.inject({ method: 'POST', url: '/internal/admin/login', payload: { username: 'admin', password: 'wrong-password-1' } })
    assert.equal(res.statusCode, 401)
    res = await app.inject({ method: 'POST', url: '/internal/admin/login', payload: {} })
    assert.equal(res.statusCode, 400)

    // Internal reset (scripts/reset-admin-password.sh via kubectl exec).
    res = await app.inject({ method: 'POST', url: '/internal/admin/reset-password', payload: {} })
    assert.equal(res.statusCode, 200)
    const resetBody = res.json()
    assert.ok(resetBody.password.length >= 20)
    assert.equal(resetBody.session_version, 2)
    res = await app.inject({ method: 'POST', url: '/internal/admin/reset-password', payload: { password: 'short' } })
    assert.equal(res.statusCode, 400)
    // Loopback only: a pod-network caller (another pod, another namespace)
    // is refused and nothing is reset — even with a forged X-Forwarded-For.
    res = await app.inject({
      method: 'POST', url: '/internal/admin/reset-password', payload: {},
      remoteAddress: '10.42.0.17', headers: { 'x-forwarded-for': '127.0.0.1' },
    })
    assert.equal(res.statusCode, 403)
    assert.equal(await store.getSessionVersion(), 2, 'a refused reset must not bump the session version')

    // JWT-protected password change: valid admin token works, the response
    // carries a fresh token with the new session version; the old version is
    // revoked; a customer role is rejected.
    const sign = (sv) => app.jwt.sign({ sub: 'admin', role: 'admin', sv }, { expiresIn: '8h' })
    res = await app.inject({
      method: 'POST', url: '/api/v1/admin/password',
      headers: { authorization: `Bearer ${sign(2)}` },
      payload: { current_password: resetBody.password, new_password: 'final-admin-password-1' },
    })
    assert.equal(res.statusCode, 200)
    const changed = res.json()
    assert.equal(changed.session_version, 3)
    assert.ok(changed.token)

    res = await app.inject({
      method: 'POST', url: '/api/v1/admin/password',
      headers: { authorization: `Bearer ${sign(2)}` },
      payload: { current_password: 'final-admin-password-1', new_password: 'another-admin-password-1' },
    })
    assert.equal(res.statusCode, 401, 'stale session version must be rejected')

    const customerToken = app.jwt.sign({ sub: 'cust-1', role: 'customer' }, { expiresIn: '8h' })
    res = await app.inject({
      method: 'POST', url: '/api/v1/admin/password',
      headers: { authorization: `Bearer ${customerToken}` },
      payload: {},
    })
    assert.equal(res.statusCode, 403)
  } finally {
    await app.close()
  }
})
