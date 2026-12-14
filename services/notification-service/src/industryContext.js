// GENERATED from libs/industry-context/node/industryContext.js -- edit there, then run scripts/sync-industry-context.sh
'use strict'

/**
 * Meridian industry context for Node services (Phase 2, FR-3) -- see libs/industry-context.
 *
 * One header carries the industry through every hop: the SPA/gateway sends
 * X-Meridian-Industry, every service reads it into a request-scoped context,
 * forwards it on outbound HTTP, and sets it as a Kafka message header on
 * every produce (FR-3.3). This module is the Node half of that contract:
 *
 *   const { createIndustryContext } = require('./industryContext')
 *   const industry = createIndustryContext({ serviceName: 'traffic-bot' })
 *   app.use(industry.expressMiddleware())            // Express inbound
 *   industry.installFastify(app)                      // Fastify inbound
 *   industry.attachAxios(client)                       // outbound HTTP
 *   const headers = industry.kafkaHeaders()             // produce
 *   industry.runWithIndustry(id, () => tick())          // generator loops
 *
 * The context is an AsyncLocalStorage store: currentIndustry() returns the
 * industry for the running async resource, null outside any request.
 */

const { AsyncLocalStorage } = require('node:async_hooks')

const HEADER = 'x-meridian-industry'

function normalize (value) {
  if (value === undefined || value === null) return null
  const s = String(value).trim()
  return s === '' ? null : s
}

function createIndustryContext (opts = {}) {
  const storage = new AsyncLocalStorage()
  const defaultIndustry = normalize(opts.defaultIndustry) || null

  function currentIndustry () {
    return storage.getStore() || null
  }

  /** Run fn with an industry in context (generator loops, cron ticks). */
  function runWithIndustry (industryId, fn) {
    const id = normalize(industryId)
    if (!id) return fn()
    return storage.run(id, fn)
  }

  /** Resolve an industry for an inbound request: header, else the default. */
  function resolveFromHeaders (headers) {
    if (!headers) return defaultIndustry
    const fromHeader = normalize(headers[HEADER] || headers[HEADER.toLowerCase()])
    return fromHeader || defaultIndustry
  }

  // --- inbound: Express -------------------------------------------------
  function expressMiddleware () {
    return function industryMiddleware (req, res, next) {
      const id = resolveFromHeaders(req.headers)
      if (!id) return next()
      storage.run(id, next)
    }
  }

  // --- inbound: Fastify --------------------------------------------------
  // Fastify hooks cannot wrap the handler in an ALS store from an earlier
  // hook, so the Fastify side decorates the request instead: handlers read
  // request.meridianIndustry, and outbound helpers fall back to it via
  // withRequestIndustry(). The gateway sets this in its onRequest hook.
  function installFastify (app, opts = {}) {
    app.addHook('onRequest', async (request) => {
      const id = resolveFromHeaders(request.headers)
      request.meridianIndustry = id || null
      if (id && request.log && typeof request.log.child === 'function') {
        // FR-3 tagging: every log line for the request carries the industry.
        request.log = request.log.child({ 'meridian.industry': id })
      }
    })
    if (opts.expressMiddleware) app.use(opts.expressMiddleware)
  }

  // --- outbound: axios ----------------------------------------------------
  function attachAxios (client) {
    if (!client || client.__industryAttached) return client
    client.__industryAttached = true
    client.interceptors.request.use((config) => {
      const id = currentIndustry()
      if (id && config.headers) config.headers[HEADER] = id
      return config
    })
    return client
  }

  // --- outbound: fetch / undici ----------------------------------------------
  // Wrap a fetch-like function so every call carries the current industry.
  function wrapFetch (fetchFn) {
    return function industryFetch (url, init = {}) {
      const id = currentIndustry()
      if (!id) return fetchFn(url, init)
      const headers = new Headers(init.headers || {})
      if (!headers.has(HEADER)) headers.set(HEADER, id)
      return fetchFn(url, Object.assign({}, init, { headers }))
    }
  }

  // --- Kafka -------------------------------------------------------------------
  // kafkajs message headers are Record<string, Buffer>. Produce side:
  //   producer.send({ topic, messages: [{ ..., headers: industry.kafkaHeaders() }] })
  // Consume side:
  //   const id = industry.industryFromKafkaHeaders(message.headers)
  function kafkaHeaders (industryId) {
    const id = normalize(industryId) || currentIndustry()
    if (!id) return {}
    return { [HEADER]: Buffer.from(id) }
  }

  function industryFromKafkaHeaders (headers) {
    if (!headers) return null
    const raw = headers[HEADER] || headers[HEADER.toLowerCase()]
    if (!raw) return null
    return normalize(Buffer.isBuffer(raw) ? raw.toString('utf8') : raw)
  }

  /**
   * Run a Kafka message handler with the message's industry in context
   * (FR-3.3: consumers restore it before doing any work).
   */
  function withKafkaIndustry (messageHeaders, fn) {
    const id = industryFromKafkaHeaders(messageHeaders)
    if (!id) return fn()
    return storage.run(id, fn)
  }

  // --- logs ---------------------------------------------------------------------
  // Pino mixin: log lines emitted while an industry is in context carry it.
  function logMixin () {
    return { 'meridian.industry': currentIndustry() }
  }

  return {
    HEADER,
    currentIndustry,
    runWithIndustry,
    resolveFromHeaders,
    expressMiddleware,
    installFastify,
    attachAxios,
    wrapFetch,
    kafkaHeaders,
    industryFromKafkaHeaders,
    withKafkaIndustry,
    logMixin,
    defaultIndustry,
  }
}

module.exports = { createIndustryContext, HEADER }