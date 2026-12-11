'use strict'

/**
 * Centralised config for demo-control-api.
 * All values are read from environment variables with sensible local defaults.
 */
module.exports = {
  PORT: parseInt(process.env.PORT || '3001', 10),
  K8S_NAMESPACE: process.env.K8S_NAMESPACE || 'meridian',

  // FR-9.1/FR-9.7: the per-install signing secret (mounted from the Secret
  // deploy.sh creates). demo-control-api verifies admin JWTs with the same
  // secret the gateway signs with. Empty => the admin password route 503s.
  JWT_SECRET: process.env.JWT_SECRET || '',
  // FR-9.2/FR-9.3: deploy.sh-generated initial admin password. Seeds the
  // demo_config.admin row on first start only; afterwards the database is
  // the source of truth (a changed password is never overwritten by this).
  ADMIN_INITIAL_PASSWORD: process.env.ADMIN_INITIAL_PASSWORD || '',
  // FR-1.4: cap on loaded industry configs (Helm demoConfig.maxIndustries).
  MAX_INDUSTRIES: parseInt(process.env.MAX_INDUSTRIES || '5', 10),

  // Downstream service URLs. Fault-agent targets come from FAULT_TARGETS when
  // set (see src/failures/targets.js); these are the fallback + non-fault uses.
  AI_SERVICE_URL:           process.env.AI_SERVICE_URL           || 'http://localhost:8085',
  IOT_SIMULATOR_URL:        process.env.IOT_SIMULATOR_URL        || 'http://localhost:8088',
  TRAFFIC_BOT_URL:          process.env.TRAFFIC_BOT_URL          || 'http://localhost:8089',
  ANALYTICS_SERVICE_URL:    process.env.ANALYTICS_SERVICE_URL    || 'http://analytics-service:8084',
  JOURNEY_SERVICE_URL:      process.env.JOURNEY_SERVICE_URL      || 'http://localhost:8093',
  CUSTOMER_ENTITY_SERVICE_URL: process.env.CUSTOMER_ENTITY_SERVICE_URL || 'http://localhost:8094',
  OPS_ENTITY_SERVICE_URL:      process.env.OPS_ENTITY_SERVICE_URL      || 'http://localhost:8094',
}
