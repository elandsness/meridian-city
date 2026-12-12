'use strict'

/**
 * FR-9.10: brute-force limit for the admin branch of the login dispatcher.
 *
 * Fixed window per client address, counting FAILED admin logins only; a
 * successful login clears the window. In-memory by design — the limit is a
 * short-window nuisance filter, never an account lockout, and the window is
 * minutes. With multiple gateway replicas each pod counts its own bucket, so
 * the effective limit is replicas × maxAttempts per address; that is an
 * accepted trade-off for a demo platform (the alternative, Redis, is not part
 * of the stack). The gateway sets Fastify's trustProxy so request.ip is the
 * real client address behind the ingress, not the load balancer's.
 */

function createLoginLimiter ({ maxAttempts = 5, windowMs = 60000 } = {}) {
  const buckets = new Map() // ip -> { count, resetAt }

  function check (ip) {
    const now = Date.now()
    const bucket = buckets.get(ip)
    if (!bucket || now >= bucket.resetAt) return { allowed: true, retryAfterSec: 0 }
    if (bucket.count >= maxAttempts) {
      return { allowed: false, retryAfterSec: Math.max(1, Math.ceil((bucket.resetAt - now) / 1000)) }
    }
    return { allowed: true, retryAfterSec: 0 }
  }

  function recordFailure (ip) {
    const now = Date.now()
    const bucket = buckets.get(ip)
    if (!bucket || now >= bucket.resetAt) {
      buckets.set(ip, { count: 1, resetAt: now + windowMs })
    } else {
      bucket.count += 1
    }
  }

  function recordSuccess (ip) {
    buckets.delete(ip)
  }

  function reset () {
    buckets.clear()
  }

  return { check, recordFailure, recordSuccess, reset, maxAttempts, windowMs }
}

module.exports = { createLoginLimiter }
