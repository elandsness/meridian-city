'use strict'

/**
 * The gateway's view of the loaded industries (Phase 2, FR-3.2/FR-4).
 *
 * demo-control-api owns the runtime config store (FR-4.1) and serves the
 * version-numbered feed (FR-4.3: GET /internal/industries?since_version=).
 * This registry polls it every ~10 s and swaps an immutable snapshot on
 * change (FR-4.4) — no gateway restart, no pod restart: an uploaded
 * industry starts serving within one poll cycle (FR-4.5).
 *
 * Rules:
 *  - An industry is "loaded" when the feed has a row for it whose status
 *    is not a removal state (FR-1.11: removing/removal_failed rows are on
 *    their way out; FR-3.2: a request naming one gets the unknown-industry
 *    400, which is how a tab falls back to the default — FR-7.2).
 *  - A missing X-Meridian-Industry header resolves to the default industry
 *    (FR-3.2). The default is whatever the feed marks is_default (FR-1.9).
 *  - Poll failures keep the last good snapshot (FR-4.6). At boot, before
 *    the first successful poll, the deploy-time ConfigMap config (the
 *    industry the install was run with) seeds the registry so the gateway
 *    routes entities even while demo-control-api is starting.
 */

const { request: undiciRequest } = require('undici')

// FR-1.11 removal lifecycle — rows in these states are not loaded.
const REMOVAL_STATES = new Set(['removing', 'removal_failed'])

// FR-3.2: the public industry routes and the asset path skip the
// unknown-industry check — they are what a tab uses to FIND a valid
// industry. Matched on the request path (no query string).
function isIndustryExemptPath (path) {
  if (path === '/api/v1/industries') return true
  if (/^\/api\/v1\/industries\/[^/]+\/config$/.test(path)) return true
  if (path.startsWith('/industry-assets/')) return true
  return false
}

class IndustryRegistry {
  /**
   * @param opts.feedUrl   demo-control-api base URL (e.g. http://demo-control-api:3001)
   * @param opts.pollMs    poll interval (FR-4.3: 10 s)
   * @param opts.logger    anything with .warn/.error/.info
   * @param opts.seedRows  bootstrap fallback: [{ industry_id, config, is_default }]
   * @param opts.fetchImpl injectable for tests ((url) => Promise<{statusCode, json}>)
   */
  constructor (opts = {}) {
    this.feedUrl = opts.feedUrl || null
    this.pollMs = opts.pollMs || 10000
    this.logger = opts.logger || console
    this._fetchImpl = opts.fetchImpl || null
    this._seedRows = opts.seedRows || []
    // Immutable snapshot state — replaced wholesale per poll, never mutated
    // in place (FR-4.4: one request/tick uses one snapshot start to finish).
    this._rows = new Map() // industry_id -> { config, is_default, status, rum_tag }
    this._defaultId = null
    this._version = -1
    this._polledOnce = false
    this._timer = null
    this._unresolvableLogged = false
    // FR-4.6 bootstrap: the deploy-time ConfigMap config seeds the registry
    // so the gateway routes entities before demo-control-api answers. The
    // first feed poll replaces it wholesale.
    for (const row of this._seedRows) {
      if (row && row.industry_id) {
        this._rows.set(row.industry_id, { config: row.config || {}, is_default: !!row.is_default, status: 'active', rum_tag: row.rum_tag ?? null })
        if (row.is_default) this._defaultId = row.industry_id
      }
    }
  }

  start () {
    if (this._timer) return
    this.pollOnce().catch(() => {})
    this._timer = setInterval(() => { this.pollOnce().catch(() => {}) }, this.pollMs)
    if (this._timer.unref) this._timer.unref()
  }

  stop () {
    if (this._timer) clearInterval(this._timer)
    this._timer = null
  }

  /** One feed poll. Never throws: a failure keeps the last good snapshot. */
  async pollOnce () {
    if (!this.feedUrl) return
    const url = `${this.feedUrl.replace(/\/$/, '')}/internal/industries?since_version=${this._version}`
    let res
    try {
      if (this._fetchImpl) {
        res = await this._fetchImpl(url)
      } else {
        const upstream = await undiciRequest(url, { headersTimeout: 5000, bodyTimeout: 5000 })
        res = { statusCode: upstream.statusCode, body: upstream.body }
        if (upstream.statusCode === 304) {
          // Nothing changed — the cheap steady state (demo-control answers 304
          // when since_version matches its config_version). Not a failure.
          await upstream.body.text().catch(() => {})
          return
        }
        if (upstream.statusCode === 200) {
          const feed = await upstream.body.json()
          this._applyFeed(feed)
          return
        }
        await upstream.body.text().catch(() => {})
        this._logPollFailure(`feed returned ${res.statusCode}`)
        return
      }
    } catch (err) {
      this._logPollFailure(err.message)
      return
    }
    if (res.statusCode === 304) return // nothing changed — the cheap steady state
    if (res.statusCode === 200) {
      this._applyFeed(await res.json())
      return
    }
    this._logPollFailure(`feed returned ${res.statusCode}`)
  }

  _applyFeed (feed) {
    const rows = new Map()
    let defaultId = null
    for (const row of feed.industries || []) {
      if (!row || !row.industry_id) continue
      rows.set(row.industry_id, { config: row.config || {}, is_default: !!row.is_default, status: row.status, rum_tag: row.rum_tag ?? null })
      if (row.is_default) defaultId = row.industry_id
    }
    // The feed is the source of truth once it has answered. An empty feed
    // (no rows at all) must not wipe a working install — that state cannot
    // occur in a healthy deployment (the default always exists, FR-1.12),
    // so treat it as a bad poll and keep the last good snapshot.
    if (rows.size === 0 && this._rows.size > 0) {
      this.logger.warn({ event: 'industry_feed', result: 'empty_feed_ignored' }, 'config feed returned no industries — keeping last good snapshot')
      return
    }
    this._rows = rows
    this._defaultId = defaultId
    this._version = typeof feed.config_version === 'number' ? feed.config_version : this._version + 1
    this._polledOnce = true
    this._unresolvableLogged = false
    this.logger.info({ event: 'industry_feed', result: 'updated', config_version: this._version, industries: [...rows.keys()] }, 'industry config feed updated')
  }

  _logPollFailure (message) {
    this.logger.warn({ event: 'industry_feed', result: 'poll_failed', error: message }, 'industry config feed poll failed — keeping last good snapshot')
  }

  /** The current snapshot. Grab once per request/tick and hold the reference. */
  snapshot () {
    return { version: this._version, rows: this._rows, defaultId: this._defaultId, loaded: this._polledOnce || this._rows.size > 0 }
  }

  /**
   * FR-3.2: resolve the request's industry.
   * Returns { id } on success, { error: 'unknown_industry', id } when the
   * header names an industry that is not loaded, and { error:
   * 'no_default_industry' } in the degenerate state where nothing is
   * loaded and no header was sent (the gateway then routes without an
   * industry rather than failing every request).
   */
  resolveIndustry (headerValue) {
    const snap = this.snapshot()
    if (headerValue !== undefined && headerValue !== null && headerValue !== '') {
      const row = snap.rows.get(headerValue)
      if (row && !REMOVAL_STATES.has(row.status)) return { id: headerValue }
      return { error: 'unknown_industry', id: headerValue }
    }
    if (snap.defaultId) return { id: snap.defaultId }
    return { error: 'no_default_industry' }
  }

  isLoaded (industryId) {
    const row = this._rows.get(industryId)
    return !!row && !REMOVAL_STATES.has(row.status)
  }

  defaultId () {
    return this._defaultId
  }

  loadedIds () {
    return [...this._rows.keys()].filter((id) => this.isLoaded(id))
  }

  /** The parsed industry config for an id, or null. */
  configFor (industryId) {
    const row = this._rows.get(industryId)
    return row ? row.config : null
  }

  /**
   * FR-7.6: the agentless RUM tag settings for an industry (raw <script> tag
   * text from the platform manual-insertion-tags API, reported by the
   * industry-scope provisioner), or null when the industry has none yet.
   * Surfaced in the browser config so the SPA can load its agent at runtime —
   * nginx no longer injects a static snippet for public-portal.
   */
  rumTagFor (industryId) {
    const row = this._rows.get(industryId)
    return row && row.rum_tag ? row.rum_tag : null
  }

  /** The industry config's entities map (for domain routing), or {}. */
  entitiesFor (industryId) {
    const cfg = this.configFor(industryId)
    return (cfg && cfg.entities) || {}
  }
}

module.exports = { IndustryRegistry, isIndustryExemptPath, REMOVAL_STATES }