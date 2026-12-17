'use strict'

/**
 * Lightweight HTTP proxy utility using undici.
 *
 * Used by routes to forward fault/fleet/traffic commands to downstream services.
 * All functions return { ok, statusCode, data } — never throw so callers get
 * a clean error object rather than an unhandled rejection.
 *
 * Phase 3 (FR-3.2): every function accepts an optional trailing `headers`
 * object so industry-scoped routes can thread X-Meridian-Industry downstream
 * (e.g. iot-simulator's header-scoped admin API). Omitted => unchanged
 * behavior for existing callers.
 */

const { request } = require('undici')

const DEFAULT_TIMEOUT_MS = 5000

function mergeHeaders (extra) {
  return extra && Object.keys(extra).length > 0 ? { 'content-type': 'application/json', ...extra } : { 'content-type': 'application/json' }
}

/**
 * POST JSON to a URL.
 * @param {string} url
 * @param {object} body
 * @param {number} [timeoutMs]
 * @param {object} [headers] extra request headers
 */
async function post (url, body = {}, timeoutMs = DEFAULT_TIMEOUT_MS, headers) {
  try {
    const { statusCode, body: responseBody } = await request(url, {
      method: 'POST',
      headers: mergeHeaders(headers),
      body: JSON.stringify(body),
      bodyTimeout: timeoutMs,
      headersTimeout: timeoutMs,
    })
    let data = {}
    try { data = await responseBody.json() } catch { await responseBody.text() }
    return { ok: statusCode >= 200 && statusCode < 300, statusCode, data }
  } catch (err) {
    return { ok: false, statusCode: 0, data: {}, error: err.message }
  }
}

/**
 * PUT JSON to a URL.
 * @param {string} url
 * @param {object} body
 * @param {number} [timeoutMs]
 * @param {object} [headers] extra request headers
 */
async function put (url, body = {}, timeoutMs = DEFAULT_TIMEOUT_MS, headers) {
  try {
    const { statusCode, body: responseBody } = await request(url, {
      method: 'PUT',
      headers: mergeHeaders(headers),
      body: JSON.stringify(body),
      bodyTimeout: timeoutMs,
      headersTimeout: timeoutMs,
    })
    let data = {}
    try { data = await responseBody.json() } catch { await responseBody.text() }
    return { ok: statusCode >= 200 && statusCode < 300, statusCode, data }
  } catch (err) {
    return { ok: false, statusCode: 0, data: {}, error: err.message }
  }
}

/**
 * GET a URL.
 * @param {string} url
 * @param {number} [timeoutMs]
 * @param {object} [headers] extra request headers
 */
async function get (url, timeoutMs = DEFAULT_TIMEOUT_MS, headers) {
  try {
    const { statusCode, body: responseBody } = await request(url, {
      method: 'GET',
      headers: mergeHeaders(headers),
      bodyTimeout: timeoutMs,
      headersTimeout: timeoutMs,
    })
    let data = {}
    try { data = await responseBody.json() } catch { await responseBody.text() }
    return { ok: statusCode >= 200 && statusCode < 300, statusCode, data }
  } catch (err) {
    return { ok: false, statusCode: 0, data: {}, error: err.message }
  }
}

/**
 * DELETE a URL.
 * @param {string} url
 * @param {number} [timeoutMs]
 * @param {object} [headers] extra request headers
 */
async function del (url, timeoutMs = DEFAULT_TIMEOUT_MS, headers) {
  try {
    const { statusCode, body: responseBody } = await request(url, {
      method: 'DELETE',
      headers: mergeHeaders(headers),
      bodyTimeout: timeoutMs,
      headersTimeout: timeoutMs,
    })
    try { await responseBody.text() } catch { /* ignore */ }
    return { ok: statusCode >= 200 && statusCode < 300, statusCode }
  } catch (err) {
    return { ok: false, statusCode: 0, error: err.message }
  }
}

module.exports = { post, put, get, del }
