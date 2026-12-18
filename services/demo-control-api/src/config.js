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
  // R1(b): the per-install internal purge secret (same Secret the gateway
  // signing key lives in; deploy.sh-generated). Sent as
  // X-Meridian-Internal-Secret on DELETE /internal/industries/{id}/purge.
  INTERNAL_PURGE_SECRET: process.env.MERIDIAN_INTERNAL_SECRET || '',
  // FR-6.3: instance-wide budget on total live generated entities (mirror of
  // demoConfig.maxActiveEntities in Helm values; entity-engine enforces it).
  DEMO_CONFIG_MAX_ACTIVE_ENTITIES: parseInt(process.env.DEMO_CONFIG_MAX_ACTIVE_ENTITIES || '1000', 10),
  // FR-9.2/FR-9.3: deploy.sh-generated initial admin password. Seeds the
  // demo_config.admin row on first start only; afterwards the database is
  // the source of truth (a changed password is never overwritten by this).
  ADMIN_INITIAL_PASSWORD: process.env.ADMIN_INITIAL_PASSWORD || '',
  // FR-1.4: cap on loaded industry configs (Helm demoConfig.maxIndustries).
  MAX_INDUSTRIES: parseInt(process.env.MAX_INDUSTRIES || '5', 10),

  // FR-5.6 (R3): grace between marking an industry `removing` and the first
  // purge attempt. Feed consumers stop generating within one poll (10 s default);
  // the grace window (AC-6 bounds generation stop at 30 s) guarantees purge
  // lands after generation has stopped, so no row can be created after the
  // purge and orphaned.
  PURGE_GRACE_MS: parseInt(process.env.PURGE_GRACE_MS || '30000', 10),

  // FR-2.4: provisioning Job launcher. In-cluster it authenticates with the
  // mounted ServiceAccount token; PROVISIONING_ENABLED=false (or no SA token,
  // e.g. local dev) disables it and every trigger is a logged no-op — uploads
  // still store and serve config.
  PROVISIONING_ENABLED: process.env.PROVISIONING_ENABLED !== 'false',
  // Provisioner Job image + script ConfigMap — the same sources the Helm hook
  // Jobs use (dynatrace-business-config.yaml), so upload-time and install-time
  // provisioning run the identical script.
  PROVISIONER_IMAGE: process.env.DT_PROVISIONER_IMAGE || 'python:3.12-slim',
  SCRIPT_CONFIG_MAP: process.env.DT_SCRIPT_CONFIG_MAP || '',
  // Per-install Dynatrace platform token Secret. The launcher hands the
  // secretKeyRef to the Jobs it creates — demo-control-api never reads the
  // token itself (FR-2.4).
  DT_TOKEN_SECRET_NAME: process.env.DT_TOKEN_SECRET_NAME || '',
  DT_TOKEN_SECRET_KEY: process.env.DT_TOKEN_SECRET_KEY || '',
  DT_APPS_URL: process.env.DT_APPS_URL || '',
  DT_INSTANCE_HASH: process.env.DT_INSTANCE_HASH || '',
  // Base URL the Jobs report their outcome to (FR-2.5), in-cluster.
  INTERNAL_BASE_URL: process.env.DEMO_CONTROL_INTERNAL_URL || '',

  // Downstream service URLs. Fault-agent targets come from FAULT_TARGETS when
  // set (see src/failures/targets.js); these are the fallback + non-fault uses.
  AI_SERVICE_URL:           process.env.AI_SERVICE_URL           || 'http://localhost:8085',
  IOT_SIMULATOR_URL:        process.env.IOT_SIMULATOR_URL        || 'http://localhost:8088',
  TRAFFIC_BOT_URL:          process.env.TRAFFIC_BOT_URL          || 'http://localhost:8089',
  ANALYTICS_SERVICE_URL:    process.env.ANALYTICS_SERVICE_URL    || 'http://analytics-service:8084',
  JOURNEY_SERVICE_URL:      process.env.JOURNEY_SERVICE_URL      || 'http://localhost:8093',
  CUSTOMER_ENTITY_SERVICE_URL: process.env.CUSTOMER_ENTITY_SERVICE_URL || 'http://localhost:8094',
  OPS_ENTITY_SERVICE_URL:      process.env.OPS_ENTITY_SERVICE_URL      || 'http://localhost:8094',
  TRANSACTION_SERVICE_URL:     process.env.TRANSACTION_SERVICE_URL     || 'http://localhost:8090',
  WORKFLOW_SERVICE_URL:        process.env.WORKFLOW_SERVICE_URL        || 'http://localhost:8083',

  // FR-5.6 (purge purgatory): which industry-scoped schema services THIS
  // instance actually runs. The chart renders INDUSTRY_DATA_SERVICES from the
  // <service>.enabled flags (journey-service and transaction-service are
  // disabled by default). A target that is not deployed can never confirm its
  // purge/seed, so it must never be queued -- the retry-until-confirmed queue
  // would hold the row forever. null (env unset) => every target (local dev,
  // tests); an explicitly empty list => no targets (chart disabled them all).
  INDUSTRY_DATA_SERVICES: process.env.INDUSTRY_DATA_SERVICES === undefined
    ? null
    : process.env.INDUSTRY_DATA_SERVICES.split(',').map((s) => s.trim()).filter(Boolean),
}
