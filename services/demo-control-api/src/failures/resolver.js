'use strict'

/**
 * Per-industry failure catalog resolution.
 *
 * The failure catalog lives inside each industry config
 * (industry.failures.catalog), so one instance can host several catalogs.
 * Which catalog answers a request is decided by the X-Meridian-Industry
 * header: the gateway validates it on every /api/v1/* request (unknown id ->
 * 400, missing -> resolved to the default), so behind the gateway this
 * resolution is trivial. Direct in-cluster callers can send anything, so
 * identity resolution here is defensive: an unknown or removal-staged header
 * falls back to the default industry -- never an error.
 *
 * Catalogs are cached per (industry_id, config_version): the store bumps one
 * counter on every config mutation, so a version mismatch rebuilds that
 * industry's catalog. targets/capabilities are industry-independent (env /
 * mounted matrix) and shared by every catalog.
 */

const { Catalog } = require('./catalog')
const { isRemovalState } = require('../industries/store')

class FailureCatalogResolver {
  /**
   * @param {object} opts
   * @param {{feed: Function}} [opts.store] the IndustryStore (null = local dev)
   * @param {object} opts.targets fault-agent base URLs per target service
   * @param {object} opts.capabilities capability matrix
   * @param {object} [opts.mountedIndustry] install-time industry config block
   * @param {object} [opts.logger]
   */
  constructor ({ store = null, targets, capabilities, mountedIndustry = {}, logger = console } = {}) {
    this.store = store
    this.targets = targets
    this.capabilities = capabilities
    this.mountedIndustry = mountedIndustry || {}
    this.logger = logger || console
    /** industry_id -> { version, catalog } */
    this.cache = new Map()
    this._mounted = null
  }

  /**
   * Resolve the catalog for one request.
   * @param {string} [headerIndustryId] raw X-Meridian-Industry header value
   * @returns {Promise<{industryId: string|null, catalog: import('./catalog').Catalog}>}
   */
  async resolve (headerIndustryId) {
    const feed = await this.safeFeed()
    const rows = (feed && feed.industries) || []
    const version = (feed && feed.config_version) || 0

    let industryId = null
    const wanted = headerIndustryId != null ? String(headerIndustryId).trim() : ''
    if (wanted) {
      const row = rows.find((r) => r.industry_id === wanted && !isRemovalState(r.status))
      if (row) {
        industryId = row.industry_id
      } else {
        this.logger.warn?.(
          { event: 'failure_catalog_identity', requested: wanted, result: 'fallback_to_default' },
          'failure catalog identity: industry not loaded -- falling back to the default',
        )
      }
    }
    if (industryId == null) {
      const def = rows.find((r) => r.is_default && !isRemovalState(r.status)) || rows.find((r) => !isRemovalState(r.status))
      industryId = def ? def.industry_id : null
    }

    if (industryId == null) {
      // No loaded rows (local dev, empty install, DB down): the mounted
      // install-time config is the only catalog there is.
      return { industryId: this.mountedIndustry.id || null, catalog: this.mountedCatalog() }
    }
    const row = rows.find((r) => r.industry_id === industryId)
    return { industryId, catalog: this.catalogFor(row, version) }
  }

  /** Catalog for the mounted install-time config (stable across calls). */
  mountedCatalog () {
    if (!this._mounted) {
      this._mounted = new Catalog(this.mountedIndustry, { targets: this.targets, capabilities: this.capabilities })
    }
    return this._mounted
  }

  catalogFor (row, version) {
    const cached = this.cache.get(row.industry_id)
    if (cached && cached.version === version) return cached.catalog
    const catalog = new Catalog(row.config || {}, { targets: this.targets, capabilities: this.capabilities })
    this.cache.set(row.industry_id, { version, catalog })
    return catalog
  }

  async safeFeed () {
    if (!this.store) return null
    try {
      return await this.store.feed()
    } catch (err) {
      this.logger.warn?.(
        { event: 'failure_catalog_feed', error: err.message },
        'industry feed unavailable -- failure catalog falls back to the mounted config',
      )
      return null
    }
  }
}

module.exports = { FailureCatalogResolver }
