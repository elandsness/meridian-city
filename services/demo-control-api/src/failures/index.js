'use strict'

/**
 * Builds the process-wide failure orchestrator from the mounted industry
 * config (INDUSTRY_CONFIG_PATH), FAULT_TARGETS and the capability matrix.
 */

const fs = require('fs')
const proxy = require('../proxy')
const { Catalog } = require('./catalog')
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

function createFailureSystem ({ logger = console, env = process.env } = {}) {
  const industry = loadIndustryConfig(env.INDUSTRY_CONFIG_PATH, logger)
  const catalog = new Catalog(industry, {
    targets: loadTargets(env),
    capabilities: loadCapabilities(env.FAULT_CAPABILITIES_PATH),
  })
  const orchestrator = new FailureOrchestrator({
    catalog,
    client: proxy,
    leaseSeconds: Number(env.FAULT_LEASE_SECONDS) || undefined,
    reconcileMs: Number(env.FAULT_RECONCILE_MS) || undefined,
    logger,
  })
  return { catalog, orchestrator }
}

module.exports = { createFailureSystem, loadIndustryConfig }
