'use strict'

/**
 * FR-5.6 / AC-6: best-effort purge of an industry's business rows from the
 * schema services when an industry is removed. Each target endpoint is
 * idempotent (DELETE ... WHERE industry_id = ?), so retries and repeated
 * removals are safe. Purge failures are logged but never fail the removal:
 * the demo_config row is already gone and the industry is out of the feed,
 * so a later re-upload + remove converges.
 */

const config = require('../config')

const ID_PATTERN = /^[a-z0-9][a-z0-9_-]{0,63}$/

const PURGE_TARGETS = Object.freeze([
  { name: 'entity-engine', url: () => config.CUSTOMER_ENTITY_SERVICE_URL },
  { name: 'journey-service', url: () => config.JOURNEY_SERVICE_URL },
  { name: 'transaction-service', url: () => config.TRANSACTION_SERVICE_URL },
  { name: 'workflow-service', url: () => config.WORKFLOW_SERVICE_URL },
])

async function purgeTarget (baseUrl, industryId, fetchFn, attempts) {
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
 * Purge one industry from every schema service. Never throws: returns a
 * per-target summary so callers can log it.
 */
async function purgeIndustryRows (industryId, { fetchFn = globalThis.fetch, logger = console, attempts = 3 } = {}) {
  if (!ID_PATTERN.test(industryId)) {
    logger.warn({ event: 'industry_purge', industry_id: industryId, result: 'skipped' },
      'industry id has an unpurgeable shape; skipping')
    return { industry_id: industryId, results: [] }
  }
  const results = []
  for (const target of PURGE_TARGETS) {
    const baseUrl = target.url()
    if (!baseUrl) {
      results.push({ target: target.name, ok: false, error: 'no url configured' })
      continue
    }
    results.push(Object.assign({ target: target.name }, await purgeTarget(baseUrl, industryId, fetchFn, attempts)))
  }
  const failed = results.filter((r) => !r.ok)
  if (failed.length) {
    logger.error({ event: 'industry_purge', industry_id: industryId, failed }, 'industry purge incomplete')
  } else {
    logger.info({ event: 'industry_purge', industry_id: industryId }, 'industry purge complete')
  }
  return { industry_id: industryId, results }
}

module.exports = { purgeIndustryRows, PURGE_TARGETS, ID_PATTERN }
