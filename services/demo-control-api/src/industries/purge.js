'use strict'

/**
 * FR-5.6 / AC-6: transport for purging an industry's business rows from the
 * schema services. Each target endpoint is idempotent (DELETE ... WHERE
 * industry_id = ?), so retries and repeated removals are safe.
 *
 * Retry-until-confirmed lives in purge-queue.js (durable queue + backoff);
 * purgeTarget here is the single HTTP attempt the queue drives.
 */

const config = require('../config')

const ID_PATTERN = /^[a-z0-9][a-z0-9_-]{0,63}$/

const PURGE_TARGETS = Object.freeze([
  { name: 'entity-engine', url: () => config.CUSTOMER_ENTITY_SERVICE_URL },
  { name: 'journey-service', url: () => config.JOURNEY_SERVICE_URL },
  { name: 'transaction-service', url: () => config.TRANSACTION_SERVICE_URL },
  { name: 'workflow-service', url: () => config.WORKFLOW_SERVICE_URL },
])

/** One purge attempt against one target. Never throws. */
async function purgeTarget (baseUrl, industryId, fetchFn, attempts = 1) {
  const url = baseUrl.replace(/\/$/, '') + '/internal/industries/' + encodeURIComponent(industryId) + '/purge'
  let lastErr
  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      const res = await fetchFn(url, {
        method: 'DELETE',
        headers: { 'X-Meridian-Internal-Secret': config.INTERNAL_PURGE_SECRET },
      })
      if (res.ok) {
        const body = await res.json().catch(() => ({}))
        return { ok: true, status: res.status, total: body.total }
      }
      lastErr = new Error(`HTTP ${res.status}`)
    } catch (err) {
      lastErr = err
    }
    if (attempt < attempts) await new Promise((r) => setTimeout(r, 250 * attempt))
  }
  return { ok: false, error: String((lastErr && lastErr.message) || lastErr) }
}

/**
 * FR-5.6 OPTION A: one seed attempt against one target -- POST
 * /internal/industries/{id}/seed. Each target seeds its own baseline rows
 * idempotently (re-seeding never duplicates), so retries are safe. A target
 * that does not know the industry yet (feed not propagated) answers non-2xx
 * and the seed queue retries with backoff until it confirms. Never throws.
 */
async function seedTarget (baseUrl, industryId, fetchFn, attempts = 1) {
  const url = baseUrl.replace(/\/$/, '') + '/internal/industries/' + encodeURIComponent(industryId) + '/seed'
  let lastErr
  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      const res = await fetchFn(url, {
        method: 'POST',
        headers: { 'X-Meridian-Internal-Secret': config.INTERNAL_PURGE_SECRET },
      })
      if (res.ok) {
        const body = await res.json().catch(() => ({}))
        return { ok: true, status: res.status, total: body.total }
      }
      lastErr = new Error(`HTTP ${res.status}`)
    } catch (err) {
      lastErr = err
    }
    if (attempt < attempts) await new Promise((r) => setTimeout(r, 250 * attempt))
  }
  return { ok: false, error: String((lastErr && lastErr.message) || lastErr) }
}

module.exports = { purgeTarget, seedTarget, PURGE_TARGETS, activeTargets, ID_PATTERN }

/**
 * FR-5.6 (purge purgatory): the purge/seed targets that exist in THIS
 * instance. The chart renders INDUSTRY_DATA_SERVICES from the <service>.
 * enabled flags; a target that is not deployed can never confirm, so it is
 * never queued. null (env unset) => every target, preserving local-dev and
 * test behaviour; an explicitly empty list => no targets.
 */
function activeTargets () {
  const allowed = config.INDUSTRY_DATA_SERVICES
  if (allowed === null) return PURGE_TARGETS
  return PURGE_TARGETS.filter((t) => allowed.includes(t.name))
}
