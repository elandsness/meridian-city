// GENERATED from libs/industry-context/node/industryConfigFeed.js -- edit there, then run scripts/sync-industry-context.sh
'use strict'

/**
 * Meridian industry config feed client (Node half, Phase 2 FR-4.3/4.4/4.6).
 *
 * Polls demo-control-api's internal industry feed
 * (GET /internal/industries?since_version=) and swaps an immutable snapshot
 * only when the version changed. Consumers read per-industry config from the
 * snapshot, never from the store's tables. A failed poll keeps the last good
 * snapshot (FR-4.6). Mirrors the Java IndustryConfigFeed and Go industryfeed.
 *
 * Wire contract (snake_case, identical across languages):
 *   {"config_version": N, "default_industry_id": "...",
 *    "industries": [{"industry_id": "...", "is_default": bool,
 *                    "status": "...", "config": {...}}]}
 */

const HEADER = 'x-meridian-industry' // re-exported for symmetry with the context lib

/** Parse the feed page into a snapshot object. Throws on malformed JSON. */
function parsePage (body) {
  const page = typeof body === 'string' ? JSON.parse(body) : body
  const industries = {}
  for (const row of Array.isArray(page.industries) ? page.industries : []) {
    const id = row && typeof row.industry_id === 'string' ? row.industry_id.trim() : ''
    if (!id) continue
    industries[id] = {
      industryId: id,
      isDefault: Boolean(row.is_default),
      status: typeof row.status === 'string' ? row.status : '',
      config: row.config === undefined || row.config === null ? null : row.config
    }
  }
  return {
    version: Number(page.config_version) || 0,
    defaultIndustryId: page.default_industry_id == null ? null : String(page.default_industry_id),
    industries
  }
}

/**
 * The real transport: global fetch (Node >= 18). 304 => unchanged (null);
 * 200 => parse; anything else throws (the poller keeps the last good snapshot).
 */
function httpFetcher (baseUrl, fetchImpl) {
  const doFetch = fetchImpl || globalThis.fetch
  return async function fetch (sinceVersion) {
    const sep = baseUrl.includes('?') ? '&' : '?'
    const url = `${baseUrl}${sep}since_version=${sinceVersion}`
    const res = await doFetch(url)
    if (res.status === 304) return null
    if (res.status !== 200) throw new Error(`industry feed HTTP ${res.status}`)
    return parsePage(await res.text())
  }
}

/**
 * Create a feed poller. `fetcher(sinceVersion)` returns a snapshot, or null
 * for "unchanged"; a thrown/rejected error keeps the last good snapshot.
 * `onSnapshot(snapshot)` fires on every version change (consumers rebuild
 * their per-industry state there -- FR-4.4: one immutable snapshot per swap).
 */
function createIndustryConfigFeed ({ fetcher, pollMillis = 10000, onSnapshot } = {}) {
  if (typeof fetcher !== 'function') throw new Error('industryConfigFeed: fetcher required')
  const interval = pollMillis > 0 ? pollMillis : 10000
  let current = { version: 0, defaultIndustryId: null, industries: {} }
  let timer = null
  let stopped = false

  async function pollOnce () {
    try {
      const fresh = await fetcher(current.version)
      if (fresh && fresh.version !== current.version) {
        current = fresh
        if (typeof onSnapshot === 'function') onSnapshot(current)
      }
    } catch (_err) {
      // FR-4.6: keep the last good snapshot; retry on the next tick.
    }
  }

  function start () {
    if (timer) return
    stopped = false
    timer = setInterval(pollOnce, interval)
    if (typeof timer.unref === 'function') timer.unref()
    pollOnce() // first poll immediately, like the Java client's 0 initial delay
  }

  function close () {
    stopped = true
    if (timer) {
      clearInterval(timer)
      timer = null
    }
  }

  function snapshot () {
    return current
  }

  return { start, close, snapshot, pollOnce, HEADER }
}

module.exports = { createIndustryConfigFeed, httpFetcher, parsePage }