'use strict'

/**
 * In-memory state tracking for demo-control-api: traffic bot status.
 *
 * Failure state lives in the failure orchestrator (src/failures/orchestrator.js),
 * which is the single owner of what is active and pushes it to every target's
 * /admin/faults under a lease.
 */

// ---------------------------------------------------------------------------
// Traffic bot state
// ---------------------------------------------------------------------------

const _traffic = {
  running: false,
  burst_active: false,
  burst_until: null,
}

function getTrafficState () {
  return { ..._traffic }
}

function setTrafficState (patch) {
  Object.assign(_traffic, patch)
}

module.exports = {
  getTrafficState, setTrafficState,
}
