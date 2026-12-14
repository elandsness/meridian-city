'use strict'

/**
 * Admin account store (FR-9.2–FR-9.8): exactly one admin per install, owned
 * by demo-control-api.
 *
 * Trust model (FR-9.3): the bcrypt hash lives in demo_config.admin and the
 * database is the source of truth from first start onward. The deploy.sh-
 * generated initial password (ADMIN_INITIAL_PASSWORD env) only seeds the row
 * when it is empty — it never overwrites a changed password on later starts.
 *
 * Session versions (FR-9.7): a password change or reset bumps
 * session_version; admin JWTs carrying an older version are rejected, which
 * signs out every other admin session without a restart (G1).
 */

const bcrypt = require('bcryptjs')
const crypto = require('crypto')
const db = require('../db')

const BCRYPT_ROUNDS = 10
const MIN_PASSWORD_LENGTH=12 // FR-9.7: new admin passwords are at least 12 characters

class AdminAuthError extends Error {
  constructor (message = 'Invalid credentials') { super(message); this.name = 'AdminAuthError' }
}
class AdminSessionRevokedError extends Error {
  constructor (message = 'Admin session revoked — sign in again') { super(message); this.name = 'AdminSessionRevokedError' }
}
class AdminValidationError extends Error {
  constructor (message) { super(message); this.name = 'AdminValidationError' }
}
class AdminUnavailableError extends Error {
  constructor (message = 'Admin store unavailable') { super(message); this.name = 'AdminUnavailableError' }
}

const errors = { AdminAuthError, AdminSessionRevokedError, AdminValidationError, AdminUnavailableError }

/** 32 hex chars — comfortably above the 20-char floor of FR-9.2. */
function generatePassword () {
  return crypto.randomBytes(16).toString('hex')
}

const silentLogger = { info () {}, warn () {}, error () {} }

class AdminStore {
  constructor ({ backend, logger, initialPassword } = {}) {
    this.backend = backend
    this.logger = logger || silentLogger
    this.initialPassword = initialPassword || ''
    this._ready = false
  }

  /** Idempotent schema/seed check; retried lazily by every operation so a
   *  start-up that missed the DB recovers on first use (FR-4.6 pattern). */
  async ensureReady () {
    if (this._ready) return
    await this.backend.ensureReady()
    this._ready = true
    await this._seedInitialPassword()
  }

  async _seedInitialPassword () {
    if (!this.initialPassword) return
    const row = await this.backend.getRow()
    if (row) return // the database is the source of truth once it exists (FR-9.3)
    const hash = await bcrypt.hash(this.initialPassword, BCRYPT_ROUNDS)
    const inserted = await this.backend.insertAdminIfAbsent({
      username: 'admin', password_hash: hash, session_version: 1,
    })
    if (inserted) {
      this.logger.info({ event: 'admin_seed', username: 'admin', result: 'ok' }, 'admin account seeded from initial password')
    }
  }

  /** Verify credentials; returns the current session version. */
  async login ({ username, password } = {}) {
    await this.ensureReady()
    const row = await this.backend.getRow()
    if (!row || !username || !password || row.username !== username) {
      throw new AdminAuthError()
    }
    const ok = await bcrypt.compare(password, row.password_hash)
    if (!ok) throw new AdminAuthError()
    return { session_version: row.session_version }
  }

  /** FR-9.7: change requires the current password; bumps the session version
   *  (signing out every other admin session) and validates the new length. */
  async changePassword ({ currentPassword, newPassword, sessionVersion } = {}) {
    await this.ensureReady()
    if (typeof newPassword !== 'string' || newPassword.length < MIN_PASSWORD_LENGTH) {
      throw new AdminValidationError(`New password must be at least ${MIN_PASSWORD_LENGTH} characters`)
    }
    const row = await this.backend.getRow()
    if (!row) throw new AdminValidationError('No admin account exists yet — use scripts/reset-admin-password.sh')
    if (sessionVersion === undefined || sessionVersion === null || sessionVersion !== row.session_version) {
      throw new AdminSessionRevokedError()
    }
    const ok = await bcrypt.compare(currentPassword || '', row.password_hash)
    if (!ok) throw new AdminAuthError('Current password is incorrect')
    const nextVersion = row.session_version + 1
    const hash = await bcrypt.hash(newPassword, BCRYPT_ROUNDS)
    const updated = await this.backend.updateAdmin({ password_hash: hash, session_version: nextVersion })
    if (!updated) throw new AdminUnavailableError()
    this.logger.info({ event: 'admin_password_change', username: 'admin', result: 'ok', session_version: nextVersion }, 'admin password changed')
    return { session_version: nextVersion }
  }

  /** FR-9.8: set a new password (generated when none is given) and bump the
   *  session version. Works with no admin row yet (disaster recovery). */
  async resetPassword ({ password } = {}) {
    await this.ensureReady()
    const pw = (password === undefined || password === null || password === '') ? generatePassword() : String(password)
    if (pw.length < MIN_PASSWORD_LENGTH) {
      throw new AdminValidationError(`Password must be at least ${MIN_PASSWORD_LENGTH} characters`)
    }
    const hash = await bcrypt.hash(pw, BCRYPT_ROUNDS)
    const row = await this.backend.getRow()
    const nextVersion = row ? row.session_version + 1 : 1
    let ok
    if (row) {
      ok = await this.backend.updateAdmin({ password_hash: hash, session_version: nextVersion })
    } else {
      ok = await this.backend.insertAdminIfAbsent({ username: 'admin', password_hash: hash, session_version: 1 })
      if (!ok) ok = await this.backend.updateAdmin({ password_hash: hash, session_version: nextVersion })
    }
    if (!ok) throw new AdminUnavailableError()
    this.logger.info({ event: 'admin_password_reset', username: 'admin', result: 'ok', session_version: nextVersion }, 'admin password reset')
    return { session_version: nextVersion, password: pw }
  }

  /** Current session version, or null when no admin row exists. */
  async getSessionVersion () {
    await this.ensureReady()
    const row = await this.backend.getRow()
    return row ? row.session_version : null
  }
}

/** Production backend: demo_config.admin in Postgres. */
function createPgAdminStore ({ logger, initialPassword } = {}) {
  const backend = {
    async ensureReady () {
      try {
        await db.init()
      } catch (err) {
        throw new AdminUnavailableError(`demo_config database unavailable: ${err.message}`)
      }
    },
    async getRow () {
      const res = await db.getPool().query(
        'SELECT username, password_hash, session_version FROM demo_config.admin WHERE id = TRUE LIMIT 1'
      )
      return res.rows[0] || null
    },
    async insertAdminIfAbsent ({ username, password_hash, session_version }) {
      const res = await db.getPool().query(
        `INSERT INTO demo_config.admin (id, username, password_hash, session_version)
         VALUES (TRUE, $1, $2, $3) ON CONFLICT (id) DO NOTHING`,
        [username, password_hash, session_version]
      )
      return res.rowCount > 0
    },
    async updateAdmin ({ password_hash, session_version }) {
      const res = await db.getPool().query(
        'UPDATE demo_config.admin SET password_hash = $1, session_version = $2, updated_at = NOW() WHERE id = TRUE',
        [password_hash, session_version]
      )
      return res.rowCount > 0
    },
  }
  return new AdminStore({ backend, logger, initialPassword })
}

/** Test backend: in-memory rows, same interface as the pg backend. */
function createMemoryAdminBackend () {
  let row = null
  return {
    async ensureReady () {},
    async getRow () { return row ? { ...row } : null },
    async insertAdminIfAbsent ({ username, password_hash, session_version }) {
      if (row) return false
      row = { username, password_hash, session_version }
      return true
    },
    async updateAdmin ({ password_hash, session_version }) {
      if (!row) return false
      row = { ...row, password_hash, session_version }
      return true
    },
  }
}

function createMemoryAdminStore ({ backend, logger, initialPassword } = {}) {
  return new AdminStore({ backend: backend ?? createMemoryAdminBackend(), logger, initialPassword })
}

module.exports = {
  AdminStore,
  createPgAdminStore,
  createMemoryAdminBackend,
  createMemoryAdminStore,
  generatePassword,
  errors,
  MIN_PASSWORD_LENGTH,
}
