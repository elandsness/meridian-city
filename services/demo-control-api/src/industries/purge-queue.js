'use strict'

/**
 * FR-5.6: the purge is retried until every schema service confirms.
 *
 * Removal ordering (R3 review): the industry row is marked `removing` first
 * (beginRemoval bumps config_version, so every feed consumer stops generating
 * for it within one poll). Enqueueing here with not_before = now + grace is
 * what orders "generation stops -> THEN purge": the first attempt only lands
 * after the grace window (AC-6 bounds generation stop at 30 s), so rows cannot
 * be created after the purge and orphaned.
 *
 * Durability: rows live in demo_config.purge_queue (Postgres) and survive a
 * demo-control restart -- a schema service that is down for hours is still
 * purged when it comes back. Each (industry_id, target) row is retried with
 * exponential backoff until that target confirms, then deleted; when an
 * industry's last row is gone the queue holds nothing for it -- no orphans.
 *
 * The memory backend serves tests and local dev; the PG backend is what
 * start() wires up.
 */

const config = require('../config')
const { getPool, init: initDb } = require('../db')
const { ID_PATTERN, PURGE_TARGETS, purgeTarget } = require('./purge')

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

function createPgPurgeBackend () {
  const pool = () => getPool()
  return {
    async ensureReady () { await initDb() },
    async upsertPending (entries, notBefore) {
      const client = await pool().connect()
      try {
        await client.query('BEGIN')
        for (const e of entries) {
          await client.query(
            `INSERT INTO demo_config.purge_queue (industry_id, target, attempts, last_error, next_attempt_at)
             VALUES ($1, $2, 0, NULL, $3)
             ON CONFLICT (industry_id, target) DO UPDATE SET
               next_attempt_at = LEAST(demo_config.purge_queue.next_attempt_at, EXCLUDED.next_attempt_at),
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
           FROM demo_config.purge_queue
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
      await pool().query('DELETE FROM demo_config.purge_queue WHERE industry_id = $1 AND target = $2', [industryId, target])
    },
    async recordFailure (industryId, target, error, nextAttemptAt) {
      await pool().query(
        `UPDATE demo_config.purge_queue
            SET attempts = attempts + 1, last_error = $3, next_attempt_at = $4, updated_at = NOW()
          WHERE industry_id = $1 AND target = $2`,
        [industryId, target, String(error).slice(0, 2000), new Date(nextAttemptAt).toISOString()],
      )
    },
    async countPending (industryId) {
      const r = await pool().query('SELECT COUNT(*)::int AS n FROM demo_config.purge_queue WHERE industry_id = $1', [industryId])
      return r.rows[0].n
    },
    async clearIndustry (industryId) {
      await pool().query('DELETE FROM demo_config.purge_queue WHERE industry_id = $1', [industryId])
    },
    async list () {
      const r = await pool().query(
        `SELECT industry_id, target, attempts, last_error, next_attempt_at
           FROM demo_config.purge_queue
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

/**
 * The purge queue. `enqueue(industryId)` is fire-and-forget from the removal
 * paths (never throws); `start()` runs the sweep loop, `processDue()` is one
 * deterministic pass (tests drive it directly).
 */
function createPurgeQueue (opts = {}) {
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
      logger.warn({ event: 'industry_purge', industry_id: industryId, result: 'skipped' },
        'industry id has an unpurgeable shape; skipping')
      return
    }
    const notBefore = Date.now() + graceMs
    const entries = PURGE_TARGETS.map((t) => ({ industry_id: industryId, target: t.name }))
    try {
      await backend.ensureReady()
      await backend.upsertPending(entries, notBefore)
    } catch (err) {
      // Never fail the removal itself; the sweep retries nothing it does not
      // know about, so surface the failure loudly here.
      logger.error({ event: 'industry_purge', industry_id: industryId, err: err.message },
        'could not enqueue purge -- business rows may be orphaned until the next removal')
    }
  }

  async function clear (industryId) {
    try {
      await backend.ensureReady()
      await backend.clearIndustry(industryId)
    } catch (err) {
      logger.error({ event: 'industry_purge', industry_id: industryId, err: err.message },
        'could not clear purge queue for re-uploaded industry')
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
        const target = PURGE_TARGETS.find((t) => t.name === row.target)
        const baseUrl = target ? target.url() : ''
        const res = baseUrl
          ? await purgeTarget(baseUrl, row.industry_id, fetchFn, 1)
          : { ok: false, error: 'no url configured' }
        touched.add(row.industry_id)
        if (res.ok) {
          await backend.deleteConfirmed(row.industry_id, row.target)
          logger.info({ event: 'industry_purge', industry_id: row.industry_id, target: row.target, result: 'confirmed', total: res.total },
            'purge target confirmed')
        } else {
          const attempts = (row.attempts || 0) + 1
          await backend.recordFailure(row.industry_id, row.target, res.error, Date.now() + backoffDelayMs(attempts))
          logger.warn({ event: 'industry_purge', industry_id: row.industry_id, target: row.target, attempts, error: res.error },
            'purge target failed; will retry')
        }
      }
      for (const industryId of touched) {
        if ((await backend.countPending(industryId)) === 0) {
          logger.info({ event: 'industry_purge', industry_id: industryId, result: 'complete' },
            'industry purge complete -- every schema service confirmed')
        }
      }
    } catch (err) {
      logger.error({ event: 'industry_purge', err: err.message }, 'purge queue sweep error')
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

module.exports = { createPurgeQueue, createMemoryPurgeBackend, createPgPurgeBackend }
