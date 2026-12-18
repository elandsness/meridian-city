'use strict'

/**
 * Industry config store (FR-4.1): one row per industry_id — the runtime
 * config store behind the Demo Config Manager (FR-1).
 *
 * Upload policy lives here so the API route stays thin:
 *  - FR-1.2: top-level keys other than `industry` / `trafficBot` are rejected.
 *  - FR-1.3: the shared validator module runs the same rules as the CLI.
 *  - FR-1.4: industry.id must be a URL-safe slug, never the reserved `global`,
 *    and the number of loaded configs stays under the Helm-set cap.
 *  - FR-1.9: exactly one default, enforced here and in the database (a unique
 *    partial index); the first uploaded config becomes the default so an
 *    install never has zero configs.
 *
 * Every mutation bumps demo_config.state.config_version in the same
 * transaction (FR-4.1) — consumers poll it (FR-4.3, later phase).
 */

const { getPool, init: initDb } = require('../db')
const { validateIndustryConfig } = require('../industry-config-validator')

const RESERVED_ID = 'global' // FR-2.10: the shared customer pool, never an upload id
const SLUG_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/
// FR-8.2: bound the id. The binding limit is Kubernetes, not the
// VARCHAR(64) column: the provisioning Jobs are named prov-<id> / deprov-<id>,
// and a Job name — like the pod's `meridian.industry` label value — may be at
// most 63 characters. 63 - len('deprov-') = 56. Over it, the upload would be
// stored but its Job could never be created.
const MAX_ID_LENGTH = 56
const TOP_LEVEL_ALLOWED = new Set(['industry', 'trafficBot']) // FR-1.2

class IndustryStoreError extends Error {
  constructor (message, status) {
    super(message)
    this.name = 'IndustryStoreError'
    this.status = status
  }
}
class IndustryValidationError extends IndustryStoreError {
  constructor (message, errors) {
    super(message, 400)
    this.name = 'IndustryValidationError'
    this.errors = errors
  }
}
class IndustryConflictError extends IndustryStoreError {
  constructor (message) { super(message, 409); this.name = 'IndustryConflictError' }
}
class IndustryNotFoundError extends IndustryStoreError {
  constructor (id) { super(`No industry config "${id}" is loaded`, 404); this.name = 'IndustryNotFoundError'; this.industryId = id }
}
class IndustryUnavailableError extends IndustryStoreError {
  constructor (message) { super(message, 503); this.name = 'IndustryUnavailableError' }
}

// Removal lifecycle (FR-1.11): a removed config keeps its row until its
// Dynatrace objects are gone, so a failed cleanup is visible and retryable.
const STATUS = Object.freeze({ REMOVING: 'removing', REMOVAL_FAILED: 'removal_failed' })
const REMOVAL_STATES = new Set([STATUS.REMOVING, STATUS.REMOVAL_FAILED])
function isRemovalState (status) { return REMOVAL_STATES.has(status) }

const errors = { IndustryStoreError, IndustryValidationError, IndustryConflictError, IndustryNotFoundError, IndustryUnavailableError }

function mapPgError (err) {
  if (err && err.code === '23505') return new IndustryConflictError('another row already holds the default flag — retry the operation')
  if (err && (err.code === 'ECONNREFUSED' || err.code === 'ETIMEDOUT' || /database .* is not reachable/i.test(err.message || ''))) {
    return new IndustryUnavailableError('database not ready')
  }
  return err instanceof IndustryStoreError ? err : new IndustryUnavailableError(err?.message || 'database error')
}

/** Counts derived for the list table (FR-1.7). */
function summarize (record) {
  const cfg = record.config || {}
  const entities = Object.entries(cfg.entities || {}).filter(([, def]) => def !== null && def !== undefined)
  const flows = entities.filter(([, def]) => def.states && def.initial)
  return {
    industry_id: record.industry_id,
    display_name: cfg.company?.name ?? null,
    status: record.status,
    is_default: !!record.is_default,
    entity_count: entities.length,
    flow_count: flows.length,
    rum_frontend_id: record.rum_frontend_id ?? null,
    segment_name: record.segment_name ?? null,
    // The list shows the log next to a failed provision or removal.
    provisioning_log: record.provisioning_log ?? null,
    uploaded_by: record.uploaded_by ?? null,
    uploaded_at: record.uploaded_at ?? null,
  }
}

// F3.4: backend methods that mutate feed-visible state (rows or the version
// counter). The store wraps them so every mutation drops the in-process feed
// cache -- exact invalidation with no TTL, safe because demo-control runs a
// single replica and all writes funnel through this store.
const FEED_MUTATING_BACKEND_METHODS = [
  'upsertIndustry',
  'removeIndustry',
  'setDefault',
  'updateProvisioning',
  'bumpVersion',
  'setRemovalState',
  // finishRemoval (cleanup-Job success) deletes the row here; without it in
  // the list the in-process feed cache keeps serving the removed row's stale
  // snapshot until some OTHER mutation drops it (feed would still list the
  // industry as `removing` after T+24h removal — AC-6 looked wrong).
  'deleteIfStatus',
]

function wrapFeedMutators (backend, store) {
  const wrapped = { ...backend }
  for (const name of FEED_MUTATING_BACKEND_METHODS) {
    const fn = backend[name]
    if (typeof fn !== 'function') continue
    wrapped[name] = async (...args) => {
      const result = await fn.apply(backend, args)
      store._feedCache = null
      store._feedGen += 1
      return result
    }
  }
  return wrapped
}

class IndustryStore {
  constructor ({ backend, logger, maxIndustries = 5, onIndustryRemoving = null } = {}) {
    // F3.4: in-process feed cache + generation counter (see feed()).
    this._feedCache = null
    this._feedGen = 0
    // F3.4: demo-control runs a single replica and every write to
    // demo_config goes through this store (db.js only runs DDL), so
    // mutation-driven cache invalidation is exact: wrap the backend's
    // mutating methods to drop the cached snapshot. This removes the
    // per-request DB round trip the failure resolver used to pay.
    this.backend = wrapFeedMutators(backend, this)
    this.logger = logger || console
    this.maxIndustries = maxIndustries
    // FR-1.11 lifecycle hook (user ruling 2026-12-17): called (awaited) when
    // a removal begins (beginRemoval) or completes immediately (remove) --
    // consumers use it to clear that industry's in-memory state so entries do
    // not outlive their industry and reconcile stops renewing their leases.
    // Wire it after construction (app.js build()). Errors are logged, never
    // thrown: removal must not fail because a consumer's cleanup failed (the
    // fault agents' lease is the backstop).
    this.onIndustryRemoving = onIndustryRemoving
    this._ready = false
  }

  async fireIndustryRemoving (id) {
    if (typeof this.onIndustryRemoving !== 'function') return
    try {
      await this.onIndustryRemoving(id)
    } catch (err) {
      this.logger.warn?.(
        { event: 'industry_remove_hook', industry_id: id, error: err?.message },
        'industry removal hook failed -- continuing removal (lease backstop applies)',
      )
    }
  }

  async ensureReady () {
    if (this._ready) return
    await this.backend.ensureReady()
    this._ready = true
  }

  /** FR-1.1/1.2/1.3/1.4/1.5: validate an uploaded overlay and store (or replace) it. */
  async upload ({ sourceYaml, uploadedBy }) {
    await this.ensureReady()
    if (typeof sourceYaml !== 'string' || !sourceYaml.trim()) {
      throw new IndustryValidationError('An uploaded YAML config body is required', ['(body): empty upload'])
    }

    // FR-1.3: the shared rules — schema + semantic checks, field paths included.
    // helmMerge:false — an upload is stored as-is, never deep-merged over the
    // chart's built-in block, so the Helm-merge-only redefinition rule is moot.
    const result = validateIndustryConfig(sourceYaml, { helmMerge: false })
    if (result.errors.length) {
      throw new IndustryValidationError('Industry config validation failed', result.errors)
    }
    if (!result.cfg || !result.isValuesOverlay) {
      throw new IndustryValidationError('Upload must be a values-<industry>.yaml overlay with a top-level `industry:` block', ['(root): missing `industry:` block'])
    }

    // FR-1.2: infrastructure settings belong in Helm, never in an overlay.
    for (const key of Object.keys(result.parsed || {})) {
      if (!TOP_LEVEL_ALLOWED.has(key)) {
        throw new IndustryValidationError(
          `Top-level key "${key}" is not allowed: infrastructure settings belong in Helm values, not an industry overlay`,
          [`(root): "${key}"`]
        )
      }
    }

    const cfg = result.cfg
    const id = cfg.id
    // FR-1.4: URL-safe slug, never the reserved id; FR-8.2: bounded length.
    if (typeof id !== 'string' || !SLUG_RE.test(id)) {
      throw new IndustryValidationError('industry.id must be a URL-safe slug (lowercase letters, digits, single hyphens)', ['industry.id'])
    }
    if (id.length > MAX_ID_LENGTH) {
      throw new IndustryValidationError(`industry.id must be at most ${MAX_ID_LENGTH} characters`, ['industry.id'])
    }
    if (id === RESERVED_ID) {
      throw new IndustryValidationError(`"${RESERVED_ID}" is a reserved industry id (the shared customer pool)`, ['industry.id'])
    }

    const existing = await this.backend.getRow(id)
    // A removal in flight is deleting this id's Dynatrace objects; a provision
    // now would race it. After a FAILED removal a re-upload is allowed: it
    // takes the row back (status resets below) and re-provisions in place.
    if (existing && existing.status === STATUS.REMOVING) {
      throw new IndustryConflictError(`"${id}" is being removed — wait for the removal to finish, then upload again`)
    }
    let count = 0
    if (!existing) {
      count = await this.backend.count()
      if (count >= this.maxIndustries) {
        throw new IndustryConflictError(`industry cap reached (${this.maxIndustries} loaded configs) — remove one before uploading another`)
      }
    }

    // FR-1.9: the first config ever becomes the default; a replace never moves
    // the flag (and the unique partial index is the database-level backstop).
    const isDefault = !existing && count === 0
    const record = {
      industry_id: id,
      source_yaml: sourceYaml,
      config: cfg,
      is_default: isDefault,
      status: 'validating',
      provisioning_log: null,
      rum_frontend_id: null,
      rum_tag: null,
      segment_name: null,
      uploaded_by: uploadedBy || null,
      uploaded_at: new Date().toISOString(),
    }
    await this.backend.upsertIndustry(record)
    this.logger.info(
      { event: 'industry_upload', industry_id: id, replaced: !!existing, is_default: isDefault, uploaded_by: record.uploaded_by },
      'industry config stored'
    )
    return { ...summarize(record), replaced: !!existing }
  }

  async list () {
    await this.ensureReady()
    const rows = await this.backend.list()
    return { items: rows.map(summarize), config_version: await this.backend.version() }
  }

  async get (id) {
    await this.ensureReady()
    const record = await this.backend.getRow(id)
    if (!record) throw new IndustryNotFoundError(id)
    return { ...summarize(record), provisioning_log: record.provisioning_log ?? null }
  }

  /**
   * The full row — not the summarized public shape. Used by the provisioning
   * launcher (FR-2.4), which needs the parsed industry block to build the
   * Job env. Never exposed over HTTP (the public routes use get()/list()).
   */
  async getRecord (id) {
    await this.ensureReady()
    const record = await this.backend.getRow(id)
    if (!record) throw new IndustryNotFoundError(id)
    return record
  }

  async getSource (id) {
    await this.ensureReady()
    const record = await this.backend.getRow(id)
    if (!record) throw new IndustryNotFoundError(id)
    return record.source_yaml
  }

  /**
   * FR-1.11 with Dynatrace cleanup: mark the row `removing` instead of deleting
   * it, so a failed cleanup Job stays visible and retryable. The row (and its
   * RUM frontend id) is deleted only when the deprovision Job succeeds
   * (finishRemoval). config_version is bumped now: this is the moment
   * generators must stop, not when Dynatrace cleanup finishes.
   * Allowed from any state except `removing` (409) — including
   * `removal_failed`, which is how a removal is retried.
   */
  async beginRemoval (id) {
    await this.ensureReady()
    const record = await this.backend.getRow(id)
    if (!record) throw new IndustryNotFoundError(id)
    if (record.is_default) {
      throw new IndustryConflictError('the default config cannot be removed — make another config the default first')
    }
    if (record.status === STATUS.REMOVING) {
      throw new IndustryConflictError(`"${id}" is already being removed`)
    }
    await this.backend.setRemovalState(id, STATUS.REMOVING, 'removal started: deleting Dynatrace objects', { bumpVersion: true })
    // Entries of the removing industry must not outlive it: clear them now
    // (this is the moment generators stop, same as the config-version bump).
    await this.fireIndustryRemoving(id)
    this.logger.info({ event: 'industry_remove', industry_id: id, result: 'started' }, 'industry config removal started')
    return {
      removed: false,
      status: STATUS.REMOVING,
      industry_id: id,
      rum_frontend_id: record.rum_frontend_id ?? null,
      config_version: await this.backend.version(),
    }
  }

  /** The deprovision Job succeeded: delete the row — only if it is still
   *  `removing` (a re-upload after a failed removal must never be deleted). */
  async finishRemoval (id) {
    await this.ensureReady()
    const deleted = await this.backend.deleteIfStatus(id, STATUS.REMOVING)
    if (deleted) this.logger.info({ event: 'industry_remove', industry_id: id, result: 'ok' }, 'industry config removed')
    return deleted
  }

  /** The deprovision Job failed (or could not start): keep the row, marked
   *  `removal_failed` with the log, so the admin can retry. */
  async failRemoval (id, log) {
    await this.ensureReady()
    const row = await this.backend.getRow(id)
    if (!row || row.status !== STATUS.REMOVING) return false
    await this.backend.setRemovalState(id, STATUS.REMOVAL_FAILED, (log || 'removal failed').slice(-8000), { bumpVersion: false })
    this.logger.warn({ event: 'industry_remove', industry_id: id, result: 'failed' }, 'industry config removal failed')
    return true
  }

  /** Immediate removal, used only when no provisioning launcher runs (local
   *  dev, Dynatrace provisioning disabled): there are no Dynatrace objects to
   *  clean up. FR-1.12: the default config cannot be removed. */
  async remove (id) {
    await this.ensureReady()
    const record = await this.backend.getRow(id)
    if (!record) throw new IndustryNotFoundError(id)
    if (record.is_default) {
      throw new IndustryConflictError('the default config cannot be removed — make another config the default first')
    }
    await this.backend.removeIndustry(id)
    await this.fireIndustryRemoving(id)
    this.logger.info({ event: 'industry_remove', industry_id: id }, 'industry config removed')
    return { removed: true, industry_id: id, config_version: await this.backend.version() }
  }

  /** FR-1.9: make a loaded config the default (takes the flag off the old one). */
  async setDefault (id) {
    await this.ensureReady()
    const record = await this.backend.getRow(id)
    if (!record) throw new IndustryNotFoundError(id)
    if (isRemovalState(record.status)) {
      throw new IndustryConflictError(`"${id}" is being removed and cannot become the default`)
    }
    await this.backend.setDefault(id)
    this.logger.info({ event: 'industry_default', industry_id: id }, 'default industry changed')
    return { industry_id: id, is_default: true, config_version: await this.backend.version() }
  }

  /**
   * FR-4.3: the runtime config feed — what every consumer polls
   * (GET /internal/industries?since_version=). Rows in a removal state are
   * included with their status: consumers stop that industry's generation
   * when they see it (FR-6.6, AC-6), and the gateway treats them as not
   * loaded (FR-3.2). The whole feed is small (maxIndustries rows), so a
   * version match is answered with 304 at the route level.
   */
  async feed () {
    await this.ensureReady()
    // F3.4: serve from the in-process cache while it is current. The
    // generation guard ensures a snapshot read across a mutation is never
    // adopted (the wrapped mutators bumped _feedGen while we were reading).
    if (this._feedCache) return this._feedCache
    const gen = this._feedGen
    // R2: ONE consistent read for rows+version (backend.feedSnapshot) -- the
    // old two-await shape could tear the pair mid-upload and pin pollers to a
    // stale snapshot until the next version change.
    const { version, rows } = await this.backend.feedSnapshot()
    const fallback = rows.find((r) => r.is_default) || null
    const payload = {
      config_version: version,
      default_industry_id: fallback ? fallback.industry_id : null,
      industries: rows.map((r) => ({
        industry_id: r.industry_id,
        is_default: !!r.is_default,
        status: r.status,
        config: r.config || {},
        // FR-7.6: the agentless RUM tag settings ride the feed so the gateway
        // can surface them in the browser config (the SPA loads the agent at
        // runtime — nginx no longer injects a static snippet).
        rum_tag: r.rum_tag ?? null,
      })),
    }
    if (gen === this._feedGen) this._feedCache = payload
    return payload
  }

  /**
   * FR-2.5: record a provisioning Job's outcome (status / log tail / RUM
   * frontend id / RUM tag). Status and log bookkeeping deliberately do NOT
   * bump config_version, so generators polling the config feed are not woken
   * by them. Exception (FR-7.6): a reported rum_tag IS browser-facing config
   * (the gateway serves it in the public browser config and the SPA loads
   * its RUM agent from it), so it bumps the version to propagate.
   */
  async setProvisioningStatus (id, fields) {
    await this.ensureReady()
    // The backend never overwrites a removal state: a provision Job (or its
    // poller) finishing after a removal started must not mark the row active.
    const updated = await this.backend.updateProvisioning(id, fields || {})
    if (updated && fields && typeof fields.rum_tag === 'string') {
      await this.backend.bumpVersion()
    }
    if (!updated) {
      const row = await this.backend.getRow(id)
      if (!row) throw new IndustryNotFoundError(id)
      this.logger.info(
        { event: 'provisioning_status', industry_id: id, status: (fields || {}).status ?? null, result: 'ignored_removal_in_progress' },
        'provisioning status ignored: industry is being removed'
      )
      return false
    }
    this.logger.info(
      { event: 'provisioning_status', industry_id: id, status: (fields || {}).status ?? null },
      'provisioning status recorded'
    )
    return true
  }
}

// ---------------------------------------------------------------------------
// Backends: Postgres (production) and in-memory (tests). Same interface.
// ---------------------------------------------------------------------------

function createPgIndustriesBackend () {
  const pool = () => getPool()
  return {
    async ensureReady () { await initDb() },
    async count () {
      const r = await pool().query('SELECT COUNT(*)::int AS n FROM demo_config.industries')
      return r.rows[0].n
    },
    async version () {
      const r = await pool().query(`SELECT config_version::text AS v FROM demo_config.state WHERE id = 'single'`)
      return r.rows[0] ? Number(r.rows[0].v) : 0
    },
    async getRow (id) {
      const r = await pool().query('SELECT * FROM demo_config.industries WHERE industry_id = $1', [id])
      return r.rows[0] ?? null
    },
    async list () {
      const r = await pool().query('SELECT * FROM demo_config.industries ORDER BY industry_id')
      return r.rows
    },
    async feedSnapshot () {
      // R2: rows + version in ONE statement -- Postgres MVCC gives a single
      // consistent snapshot. Two separate queries could tear the pair when an
      // upload lands between them, pinning every poller to a stale snapshot
      // until the next version change.
      const r = await pool().query(
        `SELECT i.*, s.config_version::text AS feed_version
           FROM demo_config.industries i
           CROSS JOIN demo_config.state s
          WHERE s.id = 'single'
          ORDER BY i.industry_id`)
      if (r.rows.length === 0) {
        // Degenerate empty feed: still report the counter consistently.
        const v = await pool().query(`SELECT config_version::text AS v FROM demo_config.state WHERE id = 'single'`)
        return { version: v.rows[0] ? Number(v.rows[0].v) : 0, rows: [] }
      }
      return { version: Number(r.rows[0].feed_version) || 0, rows: r.rows }
    },
    async upsertIndustry (record) {
      const client = await pool().connect()
      try {
        await client.query('BEGIN')
        if (record.is_default) {
          // FR-1.9: one default at a time — the unique partial index is the
          // backstop; clearing here keeps the common path race-free.
          await client.query('UPDATE demo_config.industries SET is_default = FALSE WHERE is_default')
        }
        await client.query(
          `INSERT INTO demo_config.industries
             (industry_id, source_yaml, config, is_default, status, provisioning_log, rum_frontend_id, uploaded_by, uploaded_at)
           VALUES ($1, $2, $3::jsonb, $4, $5, $6, $7, $8, $9)
           ON CONFLICT (industry_id) DO UPDATE SET
             source_yaml = EXCLUDED.source_yaml,
             config = EXCLUDED.config,
             status = EXCLUDED.status,
             provisioning_log = NULL,
             uploaded_by = EXCLUDED.uploaded_by,
             uploaded_at = EXCLUDED.uploaded_at,
             updated_at = NOW()`,
          [record.industry_id, record.source_yaml, JSON.stringify(record.config), record.is_default, record.status, record.provisioning_log, record.rum_frontend_id, record.uploaded_by, record.uploaded_at]
        )
        await client.query(`UPDATE demo_config.state SET config_version = config_version + 1, updated_at = NOW() WHERE id = 'single'`)
        await client.query('COMMIT')
      } catch (err) {
        await client.query('ROLLBACK').catch(() => {})
        throw mapPgError(err)
      } finally {
        client.release()
      }
    },
    async removeIndustry (id) {
      const client = await pool().connect()
      try {
        await client.query('BEGIN')
        await client.query('DELETE FROM demo_config.industries WHERE industry_id = $1', [id])
        await client.query(`UPDATE demo_config.state SET config_version = config_version + 1, updated_at = NOW() WHERE id = 'single'`)
        await client.query('COMMIT')
      } catch (err) {
        await client.query('ROLLBACK').catch(() => {})
        throw mapPgError(err)
      } finally {
        client.release()
      }
    },
    async setDefault (id) {
      const client = await pool().connect()
      try {
        await client.query('BEGIN')
        await client.query('UPDATE demo_config.industries SET is_default = FALSE WHERE is_default')
        await client.query('UPDATE demo_config.industries SET is_default = TRUE, updated_at = NOW() WHERE industry_id = $1', [id])
        await client.query(`UPDATE demo_config.state SET config_version = config_version + 1, updated_at = NOW() WHERE id = 'single'`)
        await client.query('COMMIT')
      } catch (err) {
        await client.query('ROLLBACK').catch(() => {})
        throw mapPgError(err)
      } finally {
        client.release()
      }
    },
    async updateProvisioning (id, fields) {
      const sets = []
      const vals = []
      let i = 1
      if ('status' in fields) { sets.push(`status = $${i++}`); vals.push(fields.status) }
      if ('provisioning_log' in fields) { sets.push(`provisioning_log = $${i++}`); vals.push(fields.provisioning_log) }
      if ('rum_frontend_id' in fields) { sets.push(`rum_frontend_id = $${i++}`); vals.push(fields.rum_frontend_id) }
      if ('rum_tag' in fields) { sets.push(`rum_tag = $${i++}`); vals.push(fields.rum_tag) }
      if ('segment_name' in fields) { sets.push(`segment_name = $${i++}`); vals.push(fields.segment_name) }
      if (!sets.length) return 0
      vals.push(id)
      const r = await pool().query(
        `UPDATE demo_config.industries SET ${sets.join(', ')}, updated_at = NOW()
         WHERE industry_id = $${i} AND status NOT IN ('${STATUS.REMOVING}', '${STATUS.REMOVAL_FAILED}')`,
        vals
      )
      return r.rowCount
    },
    async bumpVersion () {
      await pool().query(`UPDATE demo_config.state SET config_version = config_version + 1, updated_at = NOW() WHERE id = 'single'`)
    },
    async setRemovalState (id, status, log, { bumpVersion }) {
      const client = await pool().connect()
      try {
        await client.query('BEGIN')
        await client.query(
          'UPDATE demo_config.industries SET status = $1, provisioning_log = $2, updated_at = NOW() WHERE industry_id = $3',
          [status, log, id]
        )
        if (bumpVersion) {
          await client.query(`UPDATE demo_config.state SET config_version = config_version + 1, updated_at = NOW() WHERE id = 'single'`)
        }
        await client.query('COMMIT')
      } catch (err) {
        await client.query('ROLLBACK').catch(() => {})
        throw mapPgError(err)
      } finally {
        client.release()
      }
    },
    async deleteIfStatus (id, status) {
      const client = await pool().connect()
      try {
        await client.query('BEGIN')
        const r = await client.query('DELETE FROM demo_config.industries WHERE industry_id = $1 AND status = $2', [id, status])
        if (r.rowCount > 0) {
          await client.query(`UPDATE demo_config.state SET config_version = config_version + 1, updated_at = NOW() WHERE id = 'single'`)
        }
        await client.query('COMMIT')
        return r.rowCount > 0
      } catch (err) {
        await client.query('ROLLBACK').catch(() => {})
        throw mapPgError(err)
      } finally {
        client.release()
      }
    },
  }
}

function createMemoryIndustriesBackend () {
  const rows = new Map()
  let version = 0
  const snapshot = (id) => {
    const r = rows.get(id)
    return r ? { ...r, config: JSON.parse(JSON.stringify(r.config || {})) } : null
  }
  return {
    async ensureReady () {},
    async count () { return rows.size },
    async version () { return version },
    async getRow (id) { return snapshot(id) },
    async list () { return [...rows.keys()].sort().map(snapshot) },
    async feedSnapshot () {
      // R2: rows + version in one synchronous read -- no await boundary for an
      // upload to tear the pair across.
      const v = version
      return { version: v, rows: [...rows.keys()].sort().map(snapshot) }
    },
    async upsertIndustry (record) {
      version += 1
      if (record.is_default) {
        for (const [id, r] of rows) if (r.is_default) rows.set(id, { ...r, is_default: false })
      }
      const existing = rows.get(record.industry_id)
      rows.set(record.industry_id, {
        ...record,
        // A replace never moves the default flag (FR-1.5).
        is_default: record.is_default || !!(existing && existing.is_default),
      })
    },
    async removeIndustry (id) {
      rows.delete(id)
      version += 1
    },
    async setDefault (id) {
      for (const [rowId, r] of rows) if (r.is_default) rows.set(rowId, { ...r, is_default: false })
      const r = rows.get(id)
      rows.set(id, { ...r, is_default: true })
      version += 1
    },
    async updateProvisioning (id, fields) {
      const r = rows.get(id)
      if (!r) return 0
      if (isRemovalState(r.status)) return 0
      rows.set(id, { ...r, ...fields })
      return 1
    },
    async bumpVersion () { version += 1 },
    async setRemovalState (id, status, log, { bumpVersion }) {
      const r = rows.get(id)
      if (!r) return
      rows.set(id, { ...r, status, provisioning_log: log })
      if (bumpVersion) version += 1
    },
    async deleteIfStatus (id, status) {
      const r = rows.get(id)
      if (!r || r.status !== status) return false
      rows.delete(id)
      version += 1
      return true
    },
  }
}

function createPgIndustriesStore (opts = {}) {
  return new IndustryStore({ backend: createPgIndustriesBackend(), ...opts })
}

function createMemoryIndustriesStore (opts = {}) {
  return new IndustryStore({ backend: createMemoryIndustriesBackend(), ...opts })
}

module.exports = {
  IndustryStore,
  STATUS,
  isRemovalState,
  createPgIndustriesStore,
  createMemoryIndustriesStore,
  createMemoryIndustriesBackend,
  errors,
  RESERVED_ID,
  SLUG_RE,
}
