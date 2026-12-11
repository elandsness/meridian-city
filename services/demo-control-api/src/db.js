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
  _ready = true
}

function isReady () {
  return _ready
}

module.exports = { getPool, init, isReady }
