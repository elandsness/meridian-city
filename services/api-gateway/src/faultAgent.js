// GENERATED from libs/fault-agent/node/faultAgent.js -- edit there, then run scripts/sync-fault-agent.sh
'use strict'

/**
 * Uniform fault agent for Node services (Express or Fastify) -- see libs/fault-agent.
 *
 *   const { createFaultAgent } = require('./faultAgent')
 *   const faults = createFaultAgent({ serviceName: 'notification-service', database: true })
 *   app.use(faults.express())                 // Express: before your routes
 *   faults.installFastify(app)                // Fastify: on the root instance, before route plugins
 *   faults.wrapPgPool(pool)                   // real DB faults on a pg Pool
 *
 * API (cluster-internal, not routed by api-gateway):
 *   PUT    /admin/faults {lease_seconds, faults[]}  replace the whole desired set
 *   GET    /admin/faults                            service, capabilities, lease, live faults
 *   DELETE /admin/faults                            clear now
 *
 * Fault types: latency, http_error, exception, memory_leak, + db_error/db_unavailable
 * when `database: true`. A lapsed lease drops everything.
 */

const { AsyncLocalStorage } = require('node:async_hooks')

const HTTP_TYPES = ['latency', 'http_error', 'exception']
const DB_TYPES = ['db_error', 'db_unavailable']
const ADMIN_PATH = '/admin/faults'
const FAULT_SQL = 'SELECT 1 FROM meridian_fault_injected_relation'

// ---------------------------------------------------------------------------
// Globs: "*" = one segment, "**" = any depth (incl. none). Anchored.
// ---------------------------------------------------------------------------
const globCache = new Map()

function compileGlob (glob) {
  let re = '^'
  for (let i = 0; i < glob.length;) {
    const c = glob[i]
    if (c === '*') {
      if (glob[i + 1] === '*') {
        if (re.endsWith('/')) re = re.slice(0, -1) + '(?:/.*)?'
        else re += '.*'
        i += 2
      } else {
        re += '[^/]+'
        i += 1
      }
    } else {
      re += c.replace(/[.*+?^${}()|[\]\\-]/g, '\\$&')
      i += 1
    }
  }
  return new RegExp(re + '/?$')
}

function globMatches (glob, path) {
  if (!glob) return true
  if (path == null) return false
  if (!globCache.has(glob)) globCache.set(glob, compileGlob(glob))
  return globCache.get(glob).test(path)
}

function isExcludedPath (path) {
  if (!path) return true
  return path.startsWith('/admin') || path.startsWith('/health')
}

function pathOnly (url) {
  if (!url) return ''
  const q = url.indexOf('?')
  return q === -1 ? url : url.slice(0, q)
}

function entityTypeFromPath (path) {
  const i = path.indexOf('/entities/')
  if (i === -1) return null
  const t = path.slice(i + '/entities/'.length).split('/')[0]
  return t || null
}

// ---------------------------------------------------------------------------
// Specs, units of work, matching
// ---------------------------------------------------------------------------
function normalizeSpec (raw) {
  const rate = raw?.rate == null ? 1 : Number(raw.rate)
  return {
    id: String(raw?.id ?? ''),
    failure_id: raw?.failure_id ?? null,
    type: String(raw?.type ?? ''),
    rate: Number.isFinite(rate) ? Math.min(1, Math.max(0, rate)) : 1,
    match: raw?.match && typeof raw.match === 'object' ? raw.match : {},
    params: raw?.params && typeof raw.params === 'object' ? raw.params : {},
  }
}

function num (spec, key, def) {
  const v = Number(spec.params?.[key])
  return spec.params?.[key] == null || !Number.isFinite(v) ? def : v
}

function text (spec, key, def) {
  const v = spec.params?.[key]
  return v == null || String(v).trim() === '' ? def : String(v)
}

function matchStr (spec, key) {
  const v = spec.match?.[key]
  return v == null || String(v).trim() === '' ? null : String(v)
}

function roll (spec, uow, rng = Math.random) {
  if (spec.rate >= 1) return true
  if (spec.rate <= 0) return false
  if (!uow) return rng() < spec.rate
  if (!uow.decisions.has(spec.id)) uow.decisions.set(spec.id, rng() < spec.rate)
  return uow.decisions.get(spec.id)
}

function applies (spec, uow) {
  const route = matchStr(spec, 'route')
  const method = matchStr(spec, 'method')
  const entityType = matchStr(spec, 'entity_type')
  const isRequest = !!uow && uow.path != null
  if ((route || method) && !isRequest) return false
  if (route && !globMatches(route, uow.path)) return false
  if (method && method.toUpperCase() !== String(uow.method || '').toUpperCase()) return false
  if (entityType && (!uow || uow.entityType !== entityType)) return false
  return roll(spec, uow)
}

function unitOfWork ({ path = null, method = null, entityType = null } = {}) {
  return { path, method, entityType, decisions: new Map() }
}

class FaultInjectedError extends Error {
  constructor (message) {
    super(message)
    this.name = 'FaultInjectedError'
    this.statusCode = 500
  }
}

// ---------------------------------------------------------------------------
// Registry (desired set + lease)
// ---------------------------------------------------------------------------
class FaultRegistry {
  constructor ({ serviceName, database = false, extraCapabilities = [], now = () => Date.now() } = {}) {
    this.serviceName = serviceName
    this.database = database
    this.extraCapabilities = extraCapabilities
    this.now = now
    this.specs = []
    this.expiresAt = 0
  }

  capabilities () {
    const caps = [...HTTP_TYPES]
    if (this.database) caps.push(...DB_TYPES)
    caps.push('memory_leak')
    for (const c of this.extraCapabilities) if (!caps.includes(c)) caps.push(c)
    return caps
  }

  replace (leaseSeconds, rawFaults) {
    const lease = Number(leaseSeconds) > 0 ? Number(leaseSeconds) : 60
    const caps = this.capabilities()
    const applied = []
    const rejected = []
    const accepted = []
    for (const raw of Array.isArray(rawFaults) ? rawFaults : []) {
      const spec = normalizeSpec(raw)
      if (!caps.includes(spec.type)) {
        rejected.push({ id: spec.id, reason: `Unsupported fault type: ${spec.type}` })
        continue
      }
      accepted.push(spec)
      applied.push(spec.id)
    }
    this.specs = accepted
    this.expiresAt = this.now() + lease * 1000
    return { applied, rejected }
  }

  clear () {
    this.specs = []
    this.expiresAt = 0
  }

  active (type) {
    if (this.now() >= this.expiresAt) return []
    return type ? this.specs.filter((s) => s.type === type) : [...this.specs]
  }

  leaseExpiresAt () {
    return this.now() < this.expiresAt ? new Date(this.expiresAt).toISOString() : null
  }

  expireIfLapsed () {
    if (this.specs.length && this.now() >= this.expiresAt) {
      this.clear()
      return true
    }
    return false
  }
}

// ---------------------------------------------------------------------------
// memory_leak: grow to params.cap_mb over params.ramp_seconds; release when gone
// ---------------------------------------------------------------------------
class MemoryLeak {
  constructor (registry, now = () => Date.now()) {
    this.registry = registry
    this.now = now
    this.retained = []
    this.leakId = null
    this.startedAt = 0
  }

  get retainedMb () { return this.retained.length }

  sync () {
    const [spec] = this.registry.active('memory_leak')
    if (!spec) { this.release(); return }
    if (spec.id !== this.leakId) {
      this.release()
      this.leakId = spec.id
      this.startedAt = this.now()
    }
    const cap = Math.max(1, Math.floor(num(spec, 'cap_mb', 512)))
    const ramp = Math.max(0, num(spec, 'ramp_seconds', 180))
    const progress = ramp === 0 ? 1 : Math.min(1, (this.now() - this.startedAt) / 1000 / ramp)
    const target = Math.ceil(cap * progress)
    try {
      while (this.retained.length < target) this.retained.push(Buffer.alloc(1024 * 1024, 1))
    } catch {
      // out of memory: stop growing
    }
  }

  release () {
    this.retained = []
    this.leakId = null
  }
}

// ---------------------------------------------------------------------------
// Agent
// ---------------------------------------------------------------------------
function createFaultAgent ({ serviceName, database = false, extraCapabilities = [], now } = {}) {
  const registry = new FaultRegistry({
    serviceName: process.env.FAULT_AGENT_SERVICE_NAME || process.env.OTEL_SERVICE_NAME || serviceName || 'unknown-service',
    database,
    extraCapabilities,
    now,
  })
  const memory = new MemoryLeak(registry, now)
  const als = new AsyncLocalStorage()
  let ticker = null

  function startTicker () {
    if (ticker) return
    ticker = setInterval(() => {
      try { registry.expireIfLapsed(); memory.sync() } catch { /* keep ticking */ }
    }, 1000)
    ticker.unref?.()
  }

  function stop () {
    if (ticker) clearInterval(ticker)
    ticker = null
    memory.release()
  }

  function adminResponse (method, body) {
    switch (String(method).toUpperCase()) {
      case 'GET':
        return [200, {
          service: registry.serviceName,
          capabilities: registry.capabilities(),
          lease_expires_at: registry.leaseExpiresAt(),
          faults: registry.active(),
          memory_leak_retained_mb: memory.retainedMb,
        }]
      case 'PUT': {
        const result = registry.replace(body?.lease_seconds, body?.faults)
        memory.sync()
        startTicker()
        return [200, result]
      }
      case 'DELETE':
        registry.clear()
        memory.sync()
        return [200, { status: 'cleared' }]
      default:
        return [405, { error: 'method not allowed' }]
    }
  }

  /** Decide the HTTP faults for one request: { delayMs, error, exception }. */
  function decide (uow) {
    let delayMs = 0
    let error = null
    let exception = null
    for (const spec of registry.active()) {
      if (spec.type === 'latency' && applies(spec, uow)) {
        const jitter = num(spec, 'jitter_ms', 0)
        delayMs += Math.max(0, num(spec, 'delay_ms', 1000) + (jitter > 0 ? (Math.random() * 2 - 1) * jitter : 0))
      } else if (spec.type === 'http_error' && !error && applies(spec, uow)) {
        error = spec
      } else if (spec.type === 'exception' && !exception && applies(spec, uow)) {
        exception = spec
      }
    }
    return { delayMs, error, exception }
  }

  function errorBody (spec) {
    let status = Math.floor(num(spec, 'status', 503))
    if (status < 400 || status > 599) status = 503
    return [status, { error: text(spec, 'message', 'Service unavailable'), status, fault_injected: true }]
  }

  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

  function readJsonBody (req) {
    if (req.body !== undefined) return Promise.resolve(req.body)
    return new Promise((resolve) => {
      let data = ''
      req.on('data', (c) => { data += c })
      req.on('end', () => { try { resolve(data ? JSON.parse(data) : {}) } catch { resolve({}) } })
      req.on('error', () => resolve({}))
    })
  }

  /** Express middleware: mount before the routes (after express.json() is fine). */
  function express () {
    startTicker()
    return async function faultAgentMiddleware (req, res, next) {
      const path = pathOnly(req.originalUrl || req.url)
      if (path.replace(/\/$/, '') === ADMIN_PATH) {
        const body = String(req.method).toUpperCase() === 'PUT' ? await readJsonBody(req) : undefined
        const [status, payload] = adminResponse(req.method, body)
        res.status(status).json(payload)
        return
      }
      if (isExcludedPath(path)) return next()
      const uow = unitOfWork({ path, method: req.method, entityType: entityTypeFromPath(path) })
      als.run(uow, async () => {
        try {
          const { delayMs, error, exception } = decide(uow)
          if (delayMs > 0) await sleep(delayMs)
          if (error) {
            const [status, body] = errorBody(error)
            res.status(status).json(body)
            return
          }
          if (exception) {
            next(new FaultInjectedError(text(exception, 'message', `Injected failure while handling ${req.method} ${path}`)))
            return
          }
          next()
        } catch (err) {
          next(err)
        }
      })
    }
  }

  /** Fastify: call on the ROOT instance before registering route plugins. */
  function installFastify (app) {
    startTicker()
    for (const method of ['GET', 'PUT', 'DELETE']) {
      app.route({
        method,
        url: ADMIN_PATH,
        handler: async (request, reply) => {
          const [status, body] = adminResponse(method, request.body)
          return reply.code(status).send(body)
        },
      })
    }
    app.addHook('onRequest', async (request, reply) => {
      const path = pathOnly(request.url)
      if (isExcludedPath(path)) return
      const uow = unitOfWork({ path, method: request.method, entityType: entityTypeFromPath(path) })
      als.enterWith(uow)
      const { delayMs, error, exception } = decide(uow)
      if (delayMs > 0) await sleep(delayMs)
      if (error) {
        const [status, body] = errorBody(error)
        return reply.code(status).send(body)
      }
      if (exception) {
        throw new FaultInjectedError(text(exception, 'message', `Injected failure while handling ${request.method} ${path}`))
      }
    })
  }

  function firstApplying (type) {
    const uow = als.getStore() ?? null
    if (uow?.path != null && isExcludedPath(uow.path)) return null
    return registry.active(type).find((s) => applies(s, uow)) ?? null
  }

  async function beforeAcquire () {
    const spec = firstApplying('db_unavailable')
    if (!spec) return
    const timeout = Math.max(0, num(spec, 'timeout_ms', 3000))
    await sleep(timeout)
    throw new Error('timeout exceeded when trying to connect')
  }

  async function beforeQuery (client) {
    if (!firstApplying('db_error')) return
    await client.query(FAULT_SQL) // the database raises 42P01
    throw new Error('relation "meridian_fault_injected_relation" does not exist')
  }

  /** Patch a pg Pool so db_error / db_unavailable act on real DB calls. Returns the pool. */
  function wrapPgPool (pool) {
    if (!pool || pool.__faultAgentWrapped) return pool
    const query = pool.query.bind(pool)
    const connect = pool.connect.bind(pool)
    pool.query = async (...args) => {
      await beforeAcquire()
      if (firstApplying('db_error')) {
        const client = await connect()
        try { await beforeQuery(client) } finally { client.release() }
      }
      return query(...args)
    }
    pool.connect = async (...args) => {
      await beforeAcquire()
      const client = await connect(...args)
      try {
        await beforeQuery(client)
      } catch (err) {
        client.release()
        throw err
      }
      return client
    }
    pool.__faultAgentWrapped = true
    return pool
  }

  return {
    registry,
    memory,
    express,
    installFastify,
    wrapPgPool,
    adminResponse,
    decide,
    runInUnitOfWork: (opts, fn) => als.run(unitOfWork(opts), fn),
    stop,
  }
}

module.exports = {
  createFaultAgent,
  FaultRegistry,
  FaultInjectedError,
  globMatches,
  applies,
  unitOfWork,
  isExcludedPath,
  FAULT_SQL,
}
