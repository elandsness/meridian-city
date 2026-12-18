'use strict'

/**
 * FR-5.6: retry-until-confirmed queues for industry lifecycle operations.
 *
 * Two queues share one implementation (createQueue):
 *
 * - the PURGE queue: removal ordering (R3 review) -- the industry row is
 *   marked `removing` first (beginRemoval bumps config_version, so every
 *   feed consumer stops generating for it within one poll). Enqueueing here
 *   with not_before = now + grace is what orders "generation stops -> THEN
 *   purge": the first attempt only lands after the grace window (AC-6 bounds
 *   generation stop at 30 s), so rows cannot be created after the purge and
 *   orphaned.
 *
 * - the SEED queue (FR-5.6 OPTION A): after a successful upload, demo-control
 *   POSTs /internal/industries/{id}/seed to each data-owning service so the
 *   industry's baseline rows exist immediately instead of only as the
 *   generators ramp them up. Seeding is idempotent per service (re-seeding
 *   never duplicates); the queue retries each target until it confirms.
 *
 * Durability: rows live in demo_config.{purge,seed}_queue (Postgres) and
 * survive a demo-control restart -- a schema service that is down for hours is
 * still caught up when it comes back. Each (industry_id, target) row is
 * retried with exponential backoff until that target confirms, then deleted;
 * when an industry's last row is gone the queue holds nothing for it -- no
 * orphans.
 *
 * The memory backend serves tests and local dev; the PG backends are what
 * start() wires up.
 */

const config = require('../config')
const { getPool, init: initDb } = require('../db')
const { ID_PATTERN, activeTargets, purgeTarget, seedTarget } = require('./purge')

const DEFAULT_INTERVAL_MS = 10_000
const DEFAULT_BASE_BACKOFF_MS = 5_000
const DEFAULT_MAX_BACKOFF_MS = 120_000
const MAX_BATCH = 100

function key (industryId, target) {
  return `${industryId}\u0000${target}`
}

function createMemoryPurgeBackend () {
  const rows = new Map()
  return {
    async ensureReady () {},
    async upsertPending (entries, notBefore) {
      for (const e of entries) {
        const k = key(e.industry_id, e.target)
        const existing = rows.get(k)
        rows.set(k, {
          industry_id: e.industry_id,
          target: e.target,
          // Keep the attempt count across re-enqueues (backoff continuity);
          // a re-enqueue may only bring the first attempt sooner.
          attempts: existing ? existing.attempts : 0,
          last_error: null,
          next_attempt_at: existing ? Math.min(existing.next_attempt_at, notBefore) : notBefore,
        })
      }
    },
    async duePending (now, limit) {
      return [...rows.values()]
        .filter((r) => r.next_attempt_at <= now)
        .sort((a, b) => a.next_attempt_at - b.next_attempt_at)
        .slice(0, limit)
    },
    async deleteConfirmed (industryId, target) {
      rows.delete(key(industryId, target))
    },
    async recordFailure (industryId, target, error, nextAttemptAt) {
      const k = key(industryId, target)
      const r = rows.get(k)
      if (r) rows.set(k, { ...r, attempts: r.attempts + 1, last_error: error, next_attempt_at: nextAttemptAt })
    },
    async countPending (industryId) {
      let n = 0
      for (const r of rows.values()) if (r.industry_id === industryId) n += 1
      return n
    },
    async clearIndustry (industryId) {
      for (const k of [...rows.keys()]) {
        if (rows.get(k).industry_id === industryId) rows.delete(k)
      }
    },
    async list () {
      return [...rows.values()].sort((a, b) =>
        a.industry_id === b.industry_id ? a.target.localeCompare(b.target) : a.industry_id.localeCompare(b.industry_id))
    },
  }
}

function createPgBackend (table) {
  const pool = () => getPool()
  return {
    async ensureReady () { await initDb() },
    async upsertPending (entries, notBefore) {
      const client = await pool().connect()
      try {
        await client.query('BEGIN')
        for (const e of entries) {
          await client.query(
            `INSERT INTO ${table} (industry_id, target, attempts, last_error, next_attempt_at)
             VALUES ($1, $2, 0, NULL, $3)
             ON CONFLICT (industry_id, target) DO UPDATE SET
               next_attempt_at = LEAST(${table}.next_attempt_at, EXCLUDED.next_attempt_at),
               last_error = NULL,
               updated_at = NOW()`,
            [e.industry_id, e.target, new Date(notBefore).toISOString()],
          )
        }
        await client.query('COMMIT')
      } catch (err) {
        await client.query('ROLLBACK').catch(() => {})
        throw err
      } finally {
        client.release()
      }
    },
    async duePending (now, limit) {
      const r = await pool().query(
        `SELECT industry_id, target, attempts, last_error, next_attempt_at
           FROM ${table}
          WHERE next_attempt_at <= $1
          ORDER BY next_attempt_at
          LIMIT $2`,
        [new Date(now).toISOString(), limit],
      )
      return r.rows.map((row) => ({
        industry_id: row.industry_id,
        target: row.target,
        attempts: Number(row.attempts) || 0,
        last_error: row.last_error,
        next_attempt_at: new Date(row.next_attempt_at).getTime(),
      }))
    },
    async deleteConfirmed (industryId, target) {
      await pool().query(`DELETE FROM ${table} WHERE industry_id = $1 AND target = $2`, [industryId, target])
    },
    async recordFailure (industryId, target, error, nextAttemptAt) {
      await pool().query(
        `UPDATE ${table}
            SET attempts = attempts + 1, last_error = $3, next_attempt_at = $4, updated_at = NOW()
          WHERE industry_id = $1 AND target = $2`,
        [industryId, target, String(error).slice(0, 2000), new Date(nextAttemptAt).toISOString()],
      )
    },
    async countPending (industryId) {
      const r = await pool().query(`SELECT COUNT(*)::int AS n FROM ${table} WHERE industry_id = $1`, [industryId])
      return r.rows[0].n
    },
    async clearIndustry (industryId) {
      await pool().query(`DELETE FROM ${table} WHERE industry_id = $1`, [industryId])
    },
    async list () {
      const r = await pool().query(
        `SELECT industry_id, target, attempts, last_error, next_attempt_at
           FROM ${table}
          ORDER BY industry_id, target`,
      )
      return r.rows.map((row) => ({
        industry_id: row.industry_id,
        target: row.target,
        attempts: Number(row.attempts) || 0,
        last_error: row.last_error,
        next_attempt_at: new Date(row.next_attempt_at).getTime(),
      }))
    },
  }
}

function createPgPurgeBackend () { return createPgBackend('demo_config.purge_queue') }
function createPgSeedBackend () { return createPgBackend('demo_config.seed_queue') }

/**
 * The retry-until-confirmed queue. `enqueue(industryId)` is fire-and-forget
 * from the lifecycle paths (never throws); `start()` runs the sweep loop,
 * `processDue()` is one deterministic pass (tests drive it directly).
 *
 * opts.targets / opts.callTarget / opts.event / opts.noun / opts.graceMs
 * parameterize purge vs seed; defaults are the purge semantics (unchanged).
 */
function createQueue (opts = {}) {
  // FR-5.6 purge-purgatory: default to the targets THIS instance runs
  // (INDUSTRY_DATA_SERVICES, rendered from the <service>.enabled flags).
  const targets = opts.targets || activeTargets()
  const callTarget = opts.callTarget || purgeTarget
  const event = opts.event || 'industry_purge'
  const noun = opts.noun || 'purge'
  const backend = opts.backend || createMemoryPurgeBackend()
  const logger = opts.logger || console
  const fetchFn = opts.fetchFn || globalThis.fetch
  const graceMs = opts.graceMs != null ? opts.graceMs : config.PURGE_GRACE_MS
  const intervalMs = opts.intervalMs != null ? opts.intervalMs : DEFAULT_INTERVAL_MS
  const baseBackoffMs = opts.baseBackoffMs != null ? opts.baseBackoffMs : DEFAULT_BASE_BACKOFF_MS
  const maxBackoffMs = opts.maxBackoffMs != null ? opts.maxBackoffMs : DEFAULT_MAX_BACKOFF_MS

  let timer = null
  let sweeping = false

  async function enqueue (industryId) {
    if (!ID_PATTERN.test(industryId)) {
      logger.warn({ event, industry_id: industryId, result: 'skipped' },
        'industry id has an unqueueable shape; skipping')
      return
    }
    const notBefore = Date.now() + graceMs
    const entries = targets.map((t) => ({ industry_id: industryId, target: t.name }))
    try {
      await backend.ensureReady()
      await backend.upsertPending(entries, notBefore)
    } catch (err) {
      // Never fail the lifecycle operation itself; the sweep retries nothing it
      // does not know about, so surface the failure loudly here.
      logger.error({ event, industry_id: industryId, err: err.message },
        `could not enqueue ${noun} -- business rows may be stale until the next ${noun}`)
    }
  }

  async function clear (industryId) {
    try {
      await backend.ensureReady()
      await backend.clearIndustry(industryId)
    } catch (err) {
      logger.error({ event, industry_id: industryId, err: err.message },
        `could not clear ${noun} queue for re-uploaded industry`)
    }
  }

  function backoffDelayMs (attempts) {
    return Math.min(maxBackoffMs, baseBackoffMs * Math.pow(2, Math.min(Math.max(attempts - 1, 0), 6)))
  }

  async function processDue () {
    if (sweeping) return
    sweeping = true
    try {
      await backend.ensureReady()
      const due = await backend.duePending(Date.now(), MAX_BATCH)
      const touched = new Set()
      for (const row of due) {
        const target = targets.find((t) => t.name === row.target)
        if (!target) {
          // FR-5.6 purge-purgatory: the target is not deployed in this
          // instance (service disabled after this row was enqueued, or the
          // row outlived an upgrade). It can never confirm -- drop it instead
          // of retrying forever.
          await backend.deleteConfirmed(row.industry_id, row.target)
          logger.info({ event, industry_id: row.industry_id, target: row.target, result: 'dropped' },
            `${noun} row dropped -- target is not deployed in this instance`)
          touched.add(row.industry_id)
          continue
        }
        const baseUrl = target.url()
        const res = baseUrl
          ? await callTarget(baseUrl, row.industry_id, fetchFn, 1)
          : { ok: false, error: 'no url configured' }
        touched.add(row.industry_id)
        if (res.ok) {
          await backend.deleteConfirmed(row.industry_id, row.target)
          logger.info({ event, industry_id: row.industry_id, target: row.target, result: 'confirmed', total: res.total },
            `${noun} target confirmed`)
        } else {
          const attempts = (row.attempts || 0) + 1
          await backend.recordFailure(row.industry_id, row.target, res.error, Date.now() + backoffDelayMs(attempts))
          logger.warn({ event, industry_id: row.industry_id, target: row.target, attempts, error: res.error },
            `${noun} target failed; will retry`)
        }
      }
      for (const industryId of touched) {
        if ((await backend.countPending(industryId)) === 0) {
          logger.info({ event, industry_id: industryId, result: 'complete' },
            `industry ${noun} complete -- every schema service confirmed`)
        }
      }
    } catch (err) {
      logger.error({ event, err: err.message }, `${noun} queue sweep error`)
    } finally {
      sweeping = false
    }
  }

  function start () {
    if (timer) return
    timer = setInterval(() => { processDue() }, intervalMs)
  }

  function stop () {
    if (timer) clearInterval(timer)
    timer = null
  }

  return { enqueue, clear, processDue, start, stop, list: () => backend.list() }
}

/** The purge queue (FR-5.6 removal): defaults = purge semantics. */
function createPurgeQueue (opts = {}) {
  return createQueue(opts)
}

/**
 * The seed queue (FR-5.6 OPTION A upload-seeding): same durability + backoff
 * as purge, but no grace window -- seeding is additive and idempotent per
 * service, so the first attempt lands immediately; a target that does not know
 * the industry yet (feed not propagated) answers non-2xx and the queue retries
 * until it confirms.
 */
function createSeedQueue (opts = {}) {
  return createQueue({
    event: 'industry_seed',
    noun: 'seed',
    graceMs: 0,
    callTarget: seedTarget,
    ...opts,
  })
}

module.exports = {
  createPurgeQueue,
  createSeedQueue,
  createQueue,
  createMemoryPurgeBackend,
  createPgPurgeBackend,
  createPgSeedBackend,
}