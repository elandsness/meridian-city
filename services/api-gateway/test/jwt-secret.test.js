'use strict'

// FR-9.1 / AC-12: the gateway must refuse to start when JWT_SECRET is missing
// or equals the built-in default, and must start with a per-install secret.
// The fail-fast lives in start(), so it is only observable at process level —
// these tests spawn the real app as a child process.

const test = require('node:test')
const assert = require('node:assert/strict')
const { spawn } = require('node:child_process')
const path = require('node:path')

const APP = path.join(__dirname, '..', 'src', 'app.js')
const DEFAULT_SECRET='meridian-demo-secret-change-me'

// Spawn `node src/app.js` with PORT=0 plus the given overrides (null deletes a
// var). Resolves {started, code, out} once the app logs that it is listening
// (then the child is killed) or once it exits / the wait expires.
function spawnGateway (overrides = {}, waitMs = 15000) {
  return new Promise((resolve) => {
    const env = { ...process.env, PORT: '0' }
    for (const [k, v] of Object.entries(overrides)) {
      if (v === null) delete env[k]
      else env[k] = v
    }
    const child = spawn(process.execPath, [APP], { env, stdio: ['ignore', 'pipe', 'pipe'] })
    let out = ''
    let done = false
    const finish = (result) => { if (!done) { done = true; resolve(result) } }
    const onData = (d) => {
      out += d
      if (/running on port \d+/.test(out)) {
        child.kill('SIGTERM')
        finish({ started: true, code: null, out })
      }
    }
    child.stdout.on('data', onData)
    child.stderr.on('data', onData)
    child.on('exit', (code) => finish({ started: false, code, out }))
    const timer = setTimeout(() => {
      child.kill('SIGKILL')
      finish({ started: false, code: null, out, timedOut: true })
    }, waitMs)
    timer.unref()
  })
}

test('refuses to start when JWT_SECRET is missing', async () => {
  const r = await spawnGateway({ JWT_SECRET: null })
  assert.equal(r.timedOut, undefined, `gateway did not exit: ${r.out.slice(-400)}`)
  assert.equal(r.started, false)
  assert.equal(r.code, 1)
  assert.match(r.out, /JWT_SECRET/)
  assert.match(r.out, /deploy\.sh upgrade/)
})

test('refuses to start when JWT_SECRET equals the built-in default', async () => {
  const r = await spawnGateway({ JWT_SECRET: DEFAULT_SECRET })
  assert.equal(r.timedOut, undefined, `gateway did not exit: ${r.out.slice(-400)}`)
  assert.equal(r.started, false)
  assert.equal(r.code, 1)
  assert.match(r.out, /deploy\.sh upgrade/)
})

test('starts with a per-install secret', async () => {
  const r = await spawnGateway({ JWT_SECRET: 'unit-test-secret-not-the-default' })
  assert.equal(r.started, true, `gateway did not start: ${r.out.slice(-400)}`)
})