'use strict'

/**
 * Postgres access for demo-control-api's own state (the demo_config schema,
 * FR-4.1). Owns the schema + admin table via runtime DDL at startup, the same
 * pattern notification-service uses for its messages inbox. Non-fatal: if the
 * DB is unreachable the service still serves its fault/traffic routes; the
 * admin routes answer 503 until init succeeds (ensureReady retries lazily on
 * every admin operation).
 */

const { Pool } = require('pg')

let _pool = null
let _ready = false

function getPool () {
  if (!_pool) {
    _pool = new Pool({
      host: process.env.DB_HOST || 'localhost',
      port: parseInt(process.env.DB_PORT || '5432', 10),
      database: process.env.DB_NAME || 'meridian',
      user: process.env.DB_USER || 'meridian',
      password: process.env.DB_PASSWORD || 'meridian',
      max: 10,
    })
    _pool.on('error', (err) => {
      console.error(JSON.stringify({ level: 'error', msg: 'pg pool error', error: err.message }))
    })
  }
  return _pool
}

async function init () {
  const pool = getPool()
  await pool.query('CREATE SCHEMA IF NOT EXISTS demo_config')
  await pool.query(`
    CREATE TABLE IF NOT EXISTS demo_config.admin (
      id BOOLEAN PRIMARY KEY DEFAULT TRUE CHECK (id),
      username VARCHAR(64) NOT NULL DEFAULT 'admin',
      password_hash VARCHAR(100) NOT NULL,
      session_version INTEGER NOT NULL DEFAULT 1,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `)
  // FR-4.1: one row per industry_id — the runtime config store. The Demo
  // Config Manager (FR-1) writes it; services poll it via the internal
  // endpoint (FR-4.3, later phase).
  await pool.query(`
    CREATE TABLE IF NOT EXISTS demo_config.industries (
      industry_id       VARCHAR(64) PRIMARY KEY,
      source_yaml       TEXT NOT NULL,
      config            JSONB NOT NULL,
      is_default        BOOLEAN NOT NULL DEFAULT FALSE,
      status            VARCHAR(32) NOT NULL DEFAULT 'validating',
      provisioning_log  TEXT,
      rum_frontend_id   VARCHAR(128),
      rum_tag           TEXT,
      segment_name      VARCHAR(256),
      uploaded_by       VARCHAR(64),
      uploaded_at       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at        TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `)
  // FR-1.9: exactly one default, enforced in the database.
  await pool.query(`
    CREATE UNIQUE INDEX IF NOT EXISTS demo_config_industries_one_default
      ON demo_config.industries (is_default) WHERE is_default
  `)
  // FR-2.9/FR-7.6 (additive): the agentless RUM tag settings for the industry's
  // frontend, reported by the industry-scope provisioner. CREATE TABLE IF NOT
  // EXISTS never alters a table that already exists, so add the column
  // explicitly — idempotent on every boot, no-op once present.
  await pool.query('ALTER TABLE demo_config.industries ADD COLUMN IF NOT EXISTS rum_tag TEXT')
  // FR-1.7/FR-1.8 (additive): the industry's shared Dynatrace filter segment
  // name (meridian(<hash>)-<id>), reported by the industry-scope provisioner
  // and shown in the Admin table (with a copy button). Same idempotent-ALTER
  // pattern as rum_tag above.
  await pool.query('ALTER TABLE demo_config.industries ADD COLUMN IF NOT EXISTS segment_name VARCHAR(256)')
  // FR-4.1: single-row version counter, incremented in the same transaction
  // as every upload, replace, remove or default change.
  await pool.query(`
    CREATE TABLE IF NOT EXISTS demo_config.state (
      id             VARCHAR(64) PRIMARY KEY DEFAULT 'single',
      config_version BIGINT NOT NULL DEFAULT 0,
      updated_at     TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `)
  await pool.query(`
    INSERT INTO demo_config.state (id, config_version) VALUES ('single', 0) ON CONFLICT (id) DO NOTHING
  `)
  // FR-5.6 (R3): the purge retry queue -- one row per (industry, target) while
  // a purge is unconfirmed. Durable across restarts: a schema service that is
  // down at removal time is still purged when it returns.
  await pool.query(`
    CREATE TABLE IF NOT EXISTS demo_config.purge_queue (
      industry_id     VARCHAR(64) NOT NULL,
      target          VARCHAR(64) NOT NULL,
      attempts        INTEGER NOT NULL DEFAULT 0,
      last_error      TEXT,
      next_attempt_at TIMESTAMPTZ NOT NULL,
      updated_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      PRIMARY KEY (industry_id, target)
    )
  `)
  // FR-5.6 OPTION A: the upload-seed queue -- same durability semantics as
  // the purge queue; rows are (industry_id, target) seed requests retried
  // until the target service confirms its baseline seeding.
  await pool.query(`
    CREATE TABLE IF NOT EXISTS demo_config.seed_queue (
      industry_id     VARCHAR(64) NOT NULL,
      target          VARCHAR(64) NOT NULL,
      attempts        INTEGER NOT NULL DEFAULT 0,
      last_error      TEXT,
      next_attempt_at TIMESTAMPTZ NOT NULL,
      updated_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      PRIMARY KEY (industry_id, target)
    )
  `)
  _ready = true
}

function isReady () {
  return _ready
}

module.exports = { getPool, init, isReady }
