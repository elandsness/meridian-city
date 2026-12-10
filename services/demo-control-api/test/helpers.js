'use strict'

/** Shared test doubles: a recording fault-agent client and controllable timers. */

function fakeClient ({ unreachable = [], reject = {} } = {}) {
  const calls = []
  const urlTarget = (url) => url.replace(/^http:\/\//, '').split(/[:/]/)[0]
  return {
    calls,
    unreachable: new Set(unreachable),
    async put (url, body) {
      const target = urlTarget(url)
      calls.push({ method: 'PUT', target, body })
      if (this.unreachable.has(target)) return { ok: false, statusCode: 0, error: 'ECONNREFUSED' }
      const rejectTypes = reject[target] ?? []
      const rejected = body.faults.filter((f) => rejectTypes.includes(f.type)).map((f) => ({ id: f.id, reason: `Unsupported fault type: ${f.type}` }))
      const applied = body.faults.filter((f) => !rejectTypes.includes(f.type)).map((f) => f.id)
      return { ok: true, statusCode: 200, data: { applied, rejected } }
    },
    async del (url) {
      const target = urlTarget(url)
      calls.push({ method: 'DELETE', target })
      if (this.unreachable.has(target)) return { ok: false, statusCode: 0, error: 'ECONNREFUSED' }
      return { ok: true, statusCode: 200 }
    },
    async get (url) {
      const target = urlTarget(url)
      calls.push({ method: 'GET', target })
      return { ok: true, statusCode: 200, data: { service: target, capabilities: [], faults: [] } }
    },
    last (target, method) {
      return [...calls].reverse().find((c) => c.target === target && (!method || c.method === method))
    },
    reset () { calls.length = 0 },
  }
}

function fakeTimers () {
  let now = 0
  let seq = 0
  const pending = new Map()
  const intervals = new Map()
  return {
    now: () => now,
    setTimeout (fn, ms) { const id = ++seq; pending.set(id, { at: now + ms, fn }); return id },
    clearTimeout (id) { pending.delete(id) },
    setInterval (fn, ms) { const id = ++seq; intervals.set(id, { fn, ms }); return id },
    clearInterval (id) { intervals.delete(id) },
    /** Advance the clock, firing due timeouts in order; awaits the async work they kick off. */
    async advance (ms) {
      const until = now + ms
      for (;;) {
        const due = [...pending.entries()].filter(([, t]) => t.at <= until).sort((a, b) => a[1].at - b[1].at)[0]
        if (!due) break
        pending.delete(due[0])
        now = due[1].at
        due[1].fn()
        await flush()
      }
      now = until
    },
    pendingCount: () => pending.size,
  }
}

async function flush () {
  for (let i = 0; i < 20; i++) await new Promise((resolve) => setImmediate(resolve))
}

const TARGETS = {
  'customer-entity-service': 'http://customer-entity-service:8094',
  'ops-entity-service': 'http://ops-entity-service:8094',
  'ai-service': 'http://ai-service:8085',
  'analytics-service': 'http://analytics-service:8084',
  'iot-simulator': 'http://iot-simulator:8088',
}

/** Minimal industry config: one customer exception, one ops exception, an IoT device type. */
function industry (catalog) {
  return {
    entities: {
      luggage: {
        domain: 'ops',
        states: { sorted: {}, bag_lost: { isError: true }, claimed: { terminal: true } },
        transitions: [
          { from: 'sorted', to: 'bag_lost', exception: 'lost-bag' },
          { from: 'sorted', to: 'claimed' },
        ],
      },
      passenger: {
        domain: 'customer',
        states: { booked: {}, denied: { isError: true }, boarded: { terminal: true } },
        transitions: [
          { from: 'booked', to: 'denied', exception: 'boarding-denied' },
          { from: 'booked', to: 'boarded' },
        ],
      },
    },
    iot: { deviceTypes: [{ type: 'gate_sensor' }, { type: 'security_camera' }] },
    failures: { catalog },
  }
}

module.exports = { fakeClient, fakeTimers, flush, TARGETS, industry }
