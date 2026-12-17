'use strict'

/**
 * Failure orchestrator: the single owner of "which failures are active".
 *
 * Push model with a lease (docs/plans §1):
 *   - For every target it computes the FULL desired fault set (union of the
 *     fired actions of every active failure on that target) and PUTs it to
 *     the agent's /admin/faults -- immediately on start / step fire / stop /
 *     auto-clear, and every `reconcileMs` for targets that have faults (so a
 *     restarted pod gets them back).
 *   - Agents drop everything when the lease lapses, so a crashed or
 *     restarted demo-control-api can never leave a fault stuck on.
 *   - An emptied target gets DELETE /admin/faults; failed clears are retried
 *     on the next reconcile. Idle targets are never polled.
 *
 * State is in-memory only (single replica); losing it is safe because of the lease.
 */

const { FailureError } = require('./errors')
const { planConflictKeys, keysConflict } = require('./plan')

const DEFAULT_LEASE_SECONDS = 60
const DEFAULT_RECONCILE_MS = 15000

// The active map is keyed by (industry, failure id): failure ids are namespaced
// per industry config -- the same id can exist in two industries with different
// definitions, and each industry's view must track its own actives. An omitted
// industryId keys into the '' space (legacy single-industry behavior).
function activeKey (industryId, id) {
  return `${industryId ?? ''}\u0000${id}`
}

class FailureOrchestrator {
  /**
   * @param {object} opts
   * @param {import('./catalog').Catalog} opts.catalog
   * @param {{put: Function, del: Function, get: Function}} opts.client  src/proxy.js-shaped (never throws)
   * @param {number} [opts.leaseSeconds]
   * @param {number} [opts.reconcileMs]
   * @param {{setTimeout: Function, clearTimeout: Function, setInterval: Function, clearInterval: Function}} [opts.timers]
   * @param {() => number} [opts.now]
   * @param {{info: Function, warn: Function, error: Function}} [opts.logger]
   * @param {{emit: Function}} [opts.dtEvents]  optional Dynatrace event sink: emit(phase, failure)
   */
  constructor ({ catalog, client, leaseSeconds = DEFAULT_LEASE_SECONDS, reconcileMs = DEFAULT_RECONCILE_MS, timers, now, logger, dtEvents } = {}) {
    this.catalog = catalog
    this.client = client
    this.leaseSeconds = leaseSeconds
    this.reconcileMs = reconcileMs
    this.timers = timers ?? { setTimeout, clearTimeout, setInterval, clearInterval }
    this.now = now ?? (() => Date.now())
    this.log = logger ?? console
    this.dtEvents = dtEvents ?? null
    /** @type {Map<string, object>} */
    this.active = new Map()
    /** targets whose last clear failed -> retried by reconcile */
    this.pendingClear = new Set()
    /** per-target serialized push chain */
    this.queues = new Map()
    /** target -> {status, reason, applied:Set, rejected:Map} from the last push */
    this.lastPush = new Map()
    this.reconcileHandle = null
  }

  get targetUrls () { return this.catalog.targets }

  // -------------------------------------------------------------------------
  // Public API
  // -------------------------------------------------------------------------

  /**
   * @param {string} id failure id (namespaced per industry config)
   * @param {object} [body]
   * @param {object} [ctx] {industryId, catalog} -- per-industry resolution
   *   (the failure catalog belongs to each industry config). Omitted => the
   *   constructor catalog and the '' industry key space (legacy behavior).
   */
  async start (id, body = {}, ctx = {}) {
    const catalog = ctx.catalog || this.catalog
    const key = activeKey(ctx.industryId, id)
    catalog.get(id) // 404 for unknown ids
    if (this.active.has(key)) {
      throw new FailureError(409, `Failure "${id}" is already active`, { conflicts_with: [id] })
    }
    const { plan, values } = catalog.plan(id, body.params ?? {})

    const keys = planConflictKeys(plan)
    const conflicts = []
    // Conflicts are detected WITHIN the requesting industry only (user ruling
    // 2026-12-17): each industry's admin manages that industry's failure set,
    // and another industry's actives -- including entries whose industry has
    // since been removed -- must never 409 this start. The fault contract
    // itself has no industry dimension: cross-industry stacking of the same
    // fault on one target is possible; agents apply specs by id, so identical
    // specs are idempotent.
    const entryIndustry = ctx.industryId ?? ''
    for (const other of this.active.values()) {
      if ((other.industryId ?? '') !== entryIndustry) continue
      const otherKeys = planConflictKeys(other.plan)
      if (keys.some((k) => otherKeys.some((o) => keysConflict(k, o)))) conflicts.push(other.id)
    }
    if (conflicts.length) {
      throw new FailureError(409, `Conflicts with active failure(s): ${conflicts.join(', ')}`, { conflicts_with: conflicts })
    }

    const clear = this.resolveClear(id, body, catalog)
    const startedAt = this.now()
    const entry = {
      id,
      industryId: ctx.industryId ?? '',
      catalog,
      name: catalog.get(id).name || id,
      values,
      plan,
      startedAt,
      expiresAt: clear.mode === 'auto' ? startedAt + clear.minutes * 60000 : null,
      clear,
      firedSteps: 0,
      handles: [],
    }
    this.active.set(key, entry)

    // Fire every step due at t=0 right away.
    const initial = plan.steps.filter((s) => s.at <= 0).length
    entry.firedSteps = initial
    const step0Targets = this.firedTargets(entry)
    await this.push(step0Targets)

    if (step0Targets.length && step0Targets.every((t) => this.lastPush.get(t)?.status === 'unreachable')) {
      this.cancel(entry)
      this.active.delete(key)
      await this.push(step0Targets)
      throw new FailureError(502, `No target of "${id}" is reachable: ${step0Targets.join(', ')}`, {
        targets: step0Targets.map((t) => ({ service: t, status: 'unreachable', reason: this.lastPush.get(t)?.reason ?? null })),
      })
    }

    // Schedule later steps.
    plan.steps.forEach((step, i) => {
      if (i < initial) return
      entry.handles.push(this.timers.setTimeout(() => {
        if (this.active.get(key) !== entry) return
        entry.firedSteps = Math.max(entry.firedSteps, i + 1)
        this.push([...new Set(step.actions.map((a) => a.target))])
          .catch((err) => this.log.error?.(`[failures] step ${i} of ${id} failed to push: ${err.message}`))
      }, step.at * 1000))
    })

    if (entry.expiresAt) {
      entry.handles.push(this.timers.setTimeout(() => {
        this.stop(id, ctx).catch((err) => this.log.error?.(`[failures] auto-clear of ${id} failed: ${err.message}`))
      }, clear.minutes * 60000))
    }

    this.emitEvent('start', entry)
    return this.view(entry)
  }

  async stop (id, ctx = {}) {
    const key = activeKey(ctx.industryId, id)
    const entry = this.active.get(key)
    if (!entry) throw new FailureError(404, `Failure "${id}" is not active`)
    this.cancel(entry)
    this.active.delete(key)
    const targets = entry.plan.targets
    await this.push(targets)
    this.emitEvent('stop', entry)
    return { stopped: id, targets: targets.map((t) => this.targetStatus(t)) }
  }

  /**
   * Stop failures, then reconcile the targets they touched.
   * ctx.industryId set: only that industry's failures; touched targets are
   * re-pushed with the remaining desired set (faults from other industries
   * survive; targets that empty out get cleared by the push).
   * No ctx: legacy global reset -- stop everything, then DELETE /admin/faults
   * on EVERY known target regardless of tracked state.
   */
  async resetAll (ctx) {
    const wanted = ctx && ctx.industryId != null ? ctx.industryId : null
    const stopped = []
    const affected = new Set()
    for (const [key, entry] of [...this.active]) {
      if (wanted != null && entry.industryId !== wanted) continue
      this.cancel(entry)
      this.emitEvent('stop', entry)
      this.active.delete(key)
      stopped.push(entry.id)
      for (const t of this.firedTargets(entry)) affected.add(t)
    }
    if (wanted == null) {
      const results = await Promise.all(Object.keys(this.targetUrls).map((t) => this.enqueue(t, () => this.clearTarget(t))))
      return {
        stopped,
        cleared: results.filter((r) => r.ok).map((r) => r.service),
        errors: results.filter((r) => !r.ok).map((r) => ({ service: r.service, error: r.reason })),
      }
    }
    // Per-industry reset: recompute the desired set on touched targets --
    // targets still carrying another industry's faults are re-pushed, targets
    // that empty out are cleared by pushTarget.
    const targets = [...affected]
    await this.push(targets)
    const cleared = []
    const errors = []
    for (const t of targets) {
      const last = this.lastPush.get(t)
      if (last?.status === 'cleared') cleared.push(t)
      else if (last?.status === 'unreachable') errors.push({ service: t, error: last.reason })
    }
    return { stopped, cleared, errors }
  }

  /** Re-push every target that currently has faults, and retry failed clears. */
  async reconcile () {
    const targets = new Set(this.pendingClear)
    for (const entry of this.active.values()) for (const t of this.firedTargets(entry)) targets.add(t)
    await this.push([...targets])
  }

  startReconcileLoop () {
    if (this.reconcileHandle) return
    this.reconcileHandle = this.timers.setInterval(() => {
      this.reconcile().catch((err) => this.log.error?.(`[failures] reconcile failed: ${err.message}`))
    }, this.reconcileMs)
    this.reconcileHandle?.unref?.()
  }

  stopReconcileLoop () {
    if (this.reconcileHandle) this.timers.clearInterval(this.reconcileHandle)
    this.reconcileHandle = null
  }

  /** Cancel all timers without touching targets (process shutdown / tests). */
  shutdown () {
    this.stopReconcileLoop()
    for (const entry of this.active.values()) this.cancel(entry)
  }

  listActive (ctx) {
    const wanted = ctx && ctx.industryId != null ? ctx.industryId : null
    return [...this.active.values()]
      .filter((e) => wanted == null || e.industryId === wanted)
      .map((e) => this.view(e))
  }

  hasActive () { return this.active.size > 0 }

  /** Debug: every target's own view (GET /admin/faults). */
  async inspectTargets () {
    return Promise.all(Object.entries(this.targetUrls).map(async ([service, url]) => {
      const r = await this.client.get(`${url}/admin/faults`)
      return r.ok
        ? { ...r.data, service, reachable: true, service_reported: r.data?.service ?? null }
        : { service, reachable: false, error: r.error ?? `HTTP ${r.statusCode}` }
    }))
  }

  /** Desired fault specs for a target, exactly as PUT to its agent. */
  desiredFor (target) {
    const faults = []
    for (const entry of this.active.values()) {
      entry.plan.steps.slice(0, entry.firedSteps).forEach((step) => {
        for (const a of step.actions) {
          if (a.target !== target) continue
          const { target: _omit, ...spec } = a
          faults.push(spec)
        }
      })
    }
    return faults
  }

  // -------------------------------------------------------------------------
  // Internals
  // -------------------------------------------------------------------------

  resolveClear (id, body, catalog = this.catalog) {
    const cfg = catalog.clearConfig(id)
    const mode = body.clear_mode === 'auto' || body.clear_mode === 'manual' ? body.clear_mode : cfg.mode
    const requested = Number(body.clear_minutes)
    const minutes = Math.min(cfg.max, Math.max(cfg.min, Number.isFinite(requested) && requested > 0 ? requested : cfg.minutes))
    return { mode, minutes }
  }

  firedTargets (entry) {
    const set = new Set()
    entry.plan.steps.slice(0, entry.firedSteps).forEach((s) => s.actions.forEach((a) => set.add(a.target)))
    return [...set]
  }

  cancel (entry) {
    for (const h of entry.handles) this.timers.clearTimeout(h)
    entry.handles = []
  }

  enqueue (target, fn) {
    const prev = this.queues.get(target) ?? Promise.resolve()
    const next = prev.catch(() => {}).then(fn)
    this.queues.set(target, next.catch(() => {}))
    return next
  }

  async push (targets) {
    await Promise.all([...new Set(targets)].map((t) => this.enqueue(t, () => this.pushTarget(t))))
  }

  async pushTarget (target) {
    const url = this.targetUrls[target]
    if (!url) {
      this.lastPush.set(target, { status: 'unreachable', reason: 'target not deployed', applied: new Set(), rejected: new Map() })
      return
    }
    const faults = this.desiredFor(target)
    if (!faults.length) {
      await this.clearTarget(target)
      return
    }
    const r = await this.client.put(`${url}/admin/faults`, { lease_seconds: this.leaseSeconds, faults })
    if (!r.ok) {
      const reason = r.error ?? `HTTP ${r.statusCode}`
      this.lastPush.set(target, { status: 'unreachable', reason, applied: new Set(), rejected: new Map() })
      this.log.warn?.(`[failures] push to ${target} failed: ${reason}`)
      return
    }
    const applied = new Set(Array.isArray(r.data?.applied) ? r.data.applied : faults.map((f) => f.id))
    const rejected = new Map((Array.isArray(r.data?.rejected) ? r.data.rejected : []).map((x) => [x.id, x.reason]))
    this.lastPush.set(target, { status: 'applied', reason: null, applied, rejected })
    this.pendingClear.delete(target)
  }

  async clearTarget (target) {
    const url = this.targetUrls[target]
    if (!url) return { service: target, ok: false, reason: 'target not deployed' }
    const r = await this.client.del(`${url}/admin/faults`)
    if (r.ok) {
      this.pendingClear.delete(target)
      this.lastPush.set(target, { status: 'cleared', reason: null, applied: new Set(), rejected: new Map() })
      return { service: target, ok: true }
    }
    const reason = r.error ?? `HTTP ${r.statusCode}`
    this.pendingClear.add(target)
    this.lastPush.set(target, { status: 'unreachable', reason, applied: new Set(), rejected: new Map() })
    return { service: target, ok: false, reason }
  }

  /** Per-target status of one failure: applied | rejected | unreachable | pending (step not fired yet). */
  targetStatusFor (entry, target) {
    const fired = entry.plan.steps.slice(0, entry.firedSteps).flatMap((s) => s.actions).filter((a) => a.target === target)
    if (!fired.length) return { service: target, status: 'pending', reason: null }
    const last = this.lastPush.get(target)
    if (!last || last.status === 'unreachable') return { service: target, status: 'unreachable', reason: last?.reason ?? 'not pushed yet' }
    const rejected = fired.filter((a) => last.rejected.has(a.id))
    if (rejected.length) return { service: target, status: 'rejected', reason: rejected.map((a) => `${a.type}: ${last.rejected.get(a.id)}`).join('; ') }
    return { service: target, status: 'applied', reason: null }
  }

  targetStatus (target) {
    const last = this.lastPush.get(target)
    return { service: target, status: last?.status ?? 'unknown', reason: last?.reason ?? null }
  }

  view (entry) {
    return {
      id: entry.id,
      name: entry.name,
      params: entry.values,
      clear_mode: entry.clear.mode,
      clear_minutes: entry.clear.minutes,
      started_at: new Date(entry.startedAt).toISOString(),
      expires_at: entry.expiresAt ? new Date(entry.expiresAt).toISOString() : null,
      current_step: entry.firedSteps,
      total_steps: entry.plan.steps.length,
      targets: entry.plan.targets.map((t) => this.targetStatusFor(entry, t)),
    }
  }

  emitEvent (phase, entry) {
    if (!this.dtEvents) return
    Promise.resolve()
      .then(() => this.dtEvents.emit(phase, { id: entry.id, name: entry.name, def: entry.catalog && entry.catalog.has(entry.id) ? entry.catalog.get(entry.id) : {}, plan: entry.plan }))
      .catch((err) => this.log.warn?.(`[failures] dtEvents ${phase} for ${entry.id} failed: ${err.message}`))
  }
}

module.exports = { FailureOrchestrator, DEFAULT_LEASE_SECONDS, DEFAULT_RECONCILE_MS }
