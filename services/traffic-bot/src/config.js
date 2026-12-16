'use strict'

/**
 * Traffic-bot configuration (FR-4.3/FR-6.1).
 *
 * The INDUSTRY_CONFIG env (the install-time industry) remains the bootstrap:
 * it seeds the flow list and the pre-Phase-2 single-industry behaviour. When
 * DEMO_CONTROL_URL is set, the demo-config feed owns the industry set: every
 * loaded industry contributes its own flows/entity definitions, removal-state
 * rows drop out within one poll (AC-6), and a feed outage keeps the last good
 * snapshot (FR-4.6). Consumers resolve per-industry config through
 * industryConfigFor()/flowIdsFor() and rebuild on onIndustrySetChange().
 */

const { createIndustryConfigFeed, httpFetcher } = require('./industryConfigFeed')

const industryConfig = process.env.INDUSTRY_CONFIG ? JSON.parse(process.env.INDUSTRY_CONFIG) : {};

/** Flow ids from a config list whose entries are either strings or {id, ...}. */
function flowIds (list) {
  return (Array.isArray(list) ? list : [])
    .map(flow => (typeof flow === 'string' ? flow : flow?.id))
    .filter(Boolean)
}

// Install-time flow list: prefer the per-industry Dynatrace flow list, then the
// browser analytics list. Checked by length, not truthiness: the chart default
// `dynatrace.flows: []` is truthy and would otherwise shadow analytics.flows.
const INSTALL_FLOW_IDS = (() => {
  const dynatraceFlows = flowIds(industryConfig.dynatrace?.flows)
  return dynatraceFlows.length ? dynatraceFlows : flowIds(industryConfig.analytics?.flows)
})()

// --- per-industry resolution over the feed (FR-4.3/FR-4.4) ------------------

const REMOVAL_STATES = new Set(['removing', 'removal_failed'])
const isRemoval = status => REMOVAL_STATES.has(status)

let _snapshot = { version: 0, defaultIndustryId: null, industries: {} }
const _listeners = []
const _feedMode = Boolean((process.env.DEMO_CONTROL_URL || '').trim())
let _feedResponded = false

/** The industries the bot currently drives (removal-state rows excluded). */
function loadedIndustries () {
  const ids = Object.values(_snapshot.industries)
    .filter(entry => !isRemoval(entry.status))
    .map(entry => entry.industryId)
  if (_feedMode) {
    // Boot-seeding gate (R3): with the feed on it is the only source of
    // truth -- generation stays gated until the first successful poll, so an
    // industry purged while demo-control was down/unreachable can never
    // resurrect, and an answered-but-empty feed legitimately drives nothing.
    return _feedResponded ? ids.sort() : []
  }
  if (ids.length) return ids.sort()
  // Feed mode off: the install-time industry alone (FR-4.6 degenerate posture).
  const installId = industryConfig.id || ''
  return installId ? [installId] : ['']
}

/**
 * The runtime default industry: the feed's default_industry_id when feed mode
 * is on (dynamic -- an admin can change it), else the install-time industry.
 * Chat traffic tags through this (R3), so the assistant's answers, spans and
 * logs are attributable instead of floating untagged.
 */
function defaultIndustry () {
  if (_feedMode) return _snapshot.defaultIndustryId || industryConfig.id || ''
  return industryConfig.id || ''
}

/** One industry's config (the feed row's config; env bootstrap as fallback). */
function industryConfigFor (industryId) {
  const entry = _snapshot.industries[industryId]
  if (entry && !isRemoval(entry.status) && entry.config) return entry.config
  const installId = industryConfig.id || ''
  if ((industryId || '') === installId && industryConfig.id) return industryConfig
  return null
}

/** The flow ids an industry drives (same precedence as the install list). */
function flowIdsFor (industryId) {
  const cfg = industryConfigFor(industryId)
  if (!cfg) return []
  const dynatraceFlows = flowIds(cfg.dynatrace?.flows)
  return dynatraceFlows.length ? dynatraceFlows : flowIds(cfg.analytics?.flows)
}

/** Subscribe to industry-set changes (fires on every feed version swap). */
function onIndustrySetChange (listener) {
  if (typeof listener === 'function') _listeners.push(listener)
}

const feedUrl = (process.env.DEMO_CONTROL_URL || '').trim()
if (feedUrl) {
  const feed = createIndustryConfigFeed({
    fetcher: httpFetcher(feedUrl.replace(/\/+$/, '') + '/internal/industries'),
    pollMillis: parseInt(process.env.INDUSTRY_FEED_POLL_MS || '10000', 10),
    onSnapshot: snap => {
      _snapshot = snap
      _feedResponded = true // boot-seeding gate opens: the feed has answered
      for (const listener of _listeners) {
        try { listener(loadedIndustries()) } catch (err) { console.warn('[config] industry-set listener failed:', err.message) }
      }
    }
  })
  feed.start()
  console.log(`[traffic-bot] industry config feed polling ${feedUrl}/internal/industries`)
} else {
  console.log('[traffic-bot] DEMO_CONTROL_URL unset -- install-time industry only (feed mode off)')
}

module.exports = {
  PORT: parseInt(process.env.PORT || '8089', 10),
  TARGET_URL: process.env.TARGET_URL || 'http://localhost:3000',
  REQUESTS_PER_MINUTE: parseInt(process.env.REQUESTS_PER_MINUTE || '8', 10),

  FLOW_IDS: INSTALL_FLOW_IDS,

  INDUSTRY_CONFIG: industryConfig,

  // Per-industry feed resolution (FR-4.3).
  loadedIndustries,
  defaultIndustry,
  industryConfigFor,
  flowIdsFor,
  onIndustrySetChange
}