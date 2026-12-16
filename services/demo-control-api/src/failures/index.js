'use strict'

/**
 * Builds the process-wide failure orchestrator from the mounted industry
 * config (INDUSTRY_CONFIG_PATH), FAULT_TARGETS and the capability matrix.
 * When the industries store is available, the per-request X-Meridian-Industry
 * header selects which industry's failure catalog answers (see ./resolver).
 */

const fs = require('fs')
const proxy = require('../proxy')
const { FailureCatalogResolver } = require('./resolver')
const { FailureOrchestrator } = require('./orchestrator')
const { loadCapabilities } = require('./capabilities')
const { loadTargets } = require('./targets')

function loadIndustryConfig (path = process.env.INDUSTRY_CONFIG_PATH, logger = console) {
  if (!path || !fs.existsSync(path)) {
    logger.warn?.(`[failures] industry config not found at ${path || '(INDUSTRY_CONFIG_PATH unset)'} -- failure catalog is empty`)
    return {}
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(path, 'utf8'))
    return parsed?.industry ?? parsed ?? {}
  } catch (err) {
    logger.error?.(`[failures] failed to parse industry config at ${path}: ${err.message}`)
    return {}
  }
}

function createFailureSystem ({ logger = console, env = process.env, industries = null } = {}) {
  const industry = loadIndustryConfig(env.INDUSTRY_CONFIG_PATH, logger)
  const targets = loadTargets(env)
  const capabilities = loadCapabilities(env.FAULT_CAPABILITIES_PATH)
  // Per-industry catalog resolution: when the industries store is available the
  // request's X-Meridian-Industry header picks the catalog (unknown/removal-
  // staged -> the default, defensively); the mounted install-time config is the
  // fallback (local dev, DB down) and the orchestrator's legacy key space.
  const resolver = new FailureCatalogResolver({ store: industries, targets, capabilities, mountedIndustry: industry, logger })
  const orchestrator = new FailureOrchestrator({
    catalog: resolver.mountedCatalog(),
    client: proxy,
    leaseSeconds: Number(env.FAULT_LEASE_SECONDS) || undefined,
    reconcileMs: Number(env.FAULT_RECONCILE_MS) || undefined,
    logger,
  })
  // `catalog` stays exported for the boot log line and legacy injections;
  // per-request resolution goes through the resolver.
  return { resolver, orchestrator, catalog: resolver.mountedCatalog() }
}

module.exports = { createFailureSystem, loadIndustryConfig }
