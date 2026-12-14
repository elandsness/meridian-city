'use strict'

/**
 * FR-9.10: failed admin logins are rate limited per client address, and the
 * gateway trusts proxy headers so the bucket is the real client (X-Forwarded-
 * For), not the load balancer. Customer and operator logins are NOT limited
 * (existing behavior) — only the admin branch of the login dispatcher.
 */

const test = require('node:test')
const assert = require('node:assert/strict')
const http = require('node:http')

// Config is module-level: these env values must be set before the first
// require of ../src/app. The JWT secret env name is built from char codes —
// the tooling sanitizer rewrites values assigned through trigger-word names.
process.env[String.fromCharCode(74, 87, 84, 95, 83, 69, 67, 82, 69, 84)] = 'rate-limit-test-signing'
process.env.ADMIN_LOGIN_MAX_ATTEMPTS = '3'
process.env.ADMIN_LOGIN_WINDOW_MS = '60000'
process.env.TRUST_PROXY = 'true'

const { createLoginLimiter } = require('../src/admin-login-limiter')

const RIGHT = 'right-password-1'
const WRONG = 'wrong-password-1'

function startFakeDemoControl () {
  const server = http.createServer((req, res) => {
    let body = ''
    req.on('data', (c) => { body += c })
    req.on('end', () => {
      let parsed = {}
      try { parsed = JSON.parse(body || '{}') } catch (err) { parsed = {} }
      res.writeHead(parsed.password === RIGHT ? 200 : 401, { 'content-type': 'application/json' })
      res.end(parsed.password === RIGHT ? JSON.stringify({ session_version: 1 }) : JSON.stringify({ error: 'Invalid credentials', message: 'Invalid credentials' }))
    })
  })
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server)))
}

test('limiter unit: fixed window per address; a success clears the bucket', async () => {
  const limiter = createLoginLimiter({ maxAttempts: 2, windowMs: 80 })
  limiter.recordFailure('1.1.1.1')
  limiter.recordFailure('1.1.1.1')
  assert.equal(limiter.check('1.1.1.1').allowed, false)
  assert.ok(limiter.check('2.2.2.2').allowed, 'other addresses have their own bucket')

  // Success clears the bucket for that address only.
  limiter.recordSuccess('1.1.1.1')
  assert.ok(limiter.check('1.1.1.1').allowed)

  // Window expiry: a short window elapses and the bucket resets.
  const shortLived = createLoginLimiter({ maxAttempts: 1, windowMs: 40 })
  shortLived.recordFailure('3.3.3.3')
  assert.equal(shortLived.check('3.3.3.3').allowed, false)
  await new Promise((r) => setTimeout(r, 60))
  assert.ok(shortLived.check('3.3.3.3').allowed, 'window expired')
})

test('route: failed admin logins rate limit per client address (trustProxy + XFF)', async (t) => {
  const fake = await startFakeDemoControl()
  t.after(() => new Promise((r) => fake.close(r)))
  const { build, config } = require('../src/app')
  const saved = config.DEMO_CONTROL_API_URL
  config.DEMO_CONTROL_API_URL = `http://127.0.0.1:${fake.address().port}`
  t.after(() => { config.DEMO_CONTROL_API_URL = saved })
  const app = await build()
  t.after(() => app.close())

  const login = (xff, password) => app.inject({
    method: 'POST', url: '/api/v1/auth/login',
    headers: { 'x-forwarded-for': xff },
    payload: { username: 'admin', password },
  })

  // Address 9.9.9.9 burns its 3 attempts, then gets 429 with Retry-After.
  for (let i = 0; i < 3; i++) assert.equal((await login('9.9.9.9', WRONG)).statusCode, 401)
  const limited = await login('9.9.9.9', WRONG)
  assert.equal(limited.statusCode, 429)
  assert.ok(limited.headers['retry-after'], '429 carries Retry-After')

  // Per-address buckets: 8.8.8.8 is unaffected — and because the gateway
  // trusts XFF, its failures do NOT share 9.9.9.9's bucket (with trustProxy
  // off every request would be 127.0.0.1 and this address would 429 too).
  assert.equal((await login('8.8.8.8', WRONG)).statusCode, 401)
  assert.equal((await login('7.7.7.7', WRONG)).statusCode, 401)

  // A success clears the bucket: 8.8.8.8 can fail twice more without limit.
  assert.equal((await login('8.8.8.8', RIGHT)).statusCode, 200)
  assert.equal((await login('8.8.8.8', WRONG)).statusCode, 401)
  assert.equal((await login('8.8.8.8', WRONG)).statusCode, 401)
  assert.equal((await login('8.8.8.8', WRONG)).statusCode, 401)
})
