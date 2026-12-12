'use strict'

/**
 * FR-2.4/FR-2.5: the provisioning Job launcher.
 *
 * demo-control-api starts a Kubernetes Job per industry upload/removal, running
 * the same provisioner script the Helm hooks use, in industry scope
 * (DT_SCOPE=industry). The platform token is mounted into the JOB only (via the
 * existing meridian Dynatrace tokens Secret) — demo-control-api itself never
 * sees it. This service needs a namespaced Role to create/read/delete Jobs and
 * read pod logs (helm/templates/demo-control-api.yaml).
 *
 * In-cluster only: the launcher authenticates with the mounted ServiceAccount
 * token. Outside a cluster (local dev, unit tests) it is disabled and every
 * trigger is a logged no-op — uploads still store and serve config (FR-4).
 *
 * Job naming is deterministic per industry (prov-<id> / deprov-<id>): a
 * retry replaces the previous Job (409 -> delete -> create), and completed
 * Jobs are reaped by ttlSecondsAfterFinished.
 * ttlSecondsAfterFinished lets the cluster reap completed Jobs; we additionally
 * poll for the terminal state so a Job that dies before it can report its own
 * result still lands on the industry record (FR-2.5).
 */

const fs = require('node:fs')
const https = require('node:https')

const SA_TOKEN_PATH = '/var/run/secrets/kubernetes.io/serviceaccount/token'
const SA_CA_PATH = '/var/run/secrets/kubernetes.io/serviceaccount/ca.crt'
const DEFAULT_POLL_INTERVAL_MS = 5000
const DEFAULT_POLL_TIMEOUT_MS = 15 * 60 * 1000

function createProvisioningLauncher (opts = {}) {
  const config = opts.config || {}
  const store = opts.store
  const logger = opts.logger || console
  // Injectable transport for tests: (method, url, body) => Promise<{status, body}>
  const transport = opts.transport || null

  const saToken = transport ? 'test-token' : (fs.existsSync(SA_TOKEN_PATH) ? fs.readFileSync(SA_TOKEN_PATH, 'utf8').trim() : '')
  const saCa = transport ? null : (fs.existsSync(SA_CA_PATH) ? fs.readFileSync(SA_CA_PATH) : null)
  const enabled = config.PROVISIONING_ENABLED !== false && !!saToken
  const pollIntervalMs = config.POLL_INTERVAL_MS || DEFAULT_POLL_INTERVAL_MS
  const pollTimeoutMs = config.POLL_TIMEOUT_MS || DEFAULT_POLL_TIMEOUT_MS
  const namespace = config.K8S_NAMESPACE || process.env.K8S_NAMESPACE || 'default'
  const apiBase = config.K8S_API_BASE ||
    (process.env.KUBERNETES_SERVICE_HOST ? `https://${process.env.KUBERNETES_SERVICE_HOST}:${process.env.KUBERNETES_SERVICE_PORT || 443}` : '')

  const timers = new Set()
  let stopped = false

  function log (level, obj, msg) {
    if (logger && typeof logger[level] === 'function') logger[level](obj, msg)
  }

  function k8sRequest (method, path, body) {
    if (transport) return transport(method, apiBase + path, body)
    return new Promise((resolve, reject) => {
      const data = body === undefined || body === null ? null : JSON.stringify(body)
      const req = https.request({
        method,
        host: new URL(apiBase).hostname,
        port: new URL(apiBase).port,
        path,
        ca: saCa || undefined,
        headers: data
          ? { Authorization: `Bearer ${saToken}`, 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) }
          : { Authorization: `Bearer ${saToken}` },
        rejectUnauthorized: true,
        timeout: 15000,
      }, (res) => {
        let raw = ''
        res.on('data', (c) => { raw += c })
        res.on('end', () => {
          let parsed = null
          try { parsed = raw ? JSON.parse(raw) : null } catch (err) { parsed = raw }
          resolve({ status: res.statusCode, body: parsed })
        })
      })
      req.on('timeout', () => req.destroy(new Error('k8s api timeout')))
      req.on('error', reject)
      if (data) req.write(data)
      req.end()
    })
  }

  function jobName (prefix, industryId) {
    return `${prefix}-${industryId}`
  }

  function buildJob (name, env, image) {
    const labels = {
      app: 'meridian-provisioner',
      'meridian-provisioning-job': name,
    }
    return {
      apiVersion: 'batch/v1',
      kind: 'Job',
      metadata: { name, namespace, labels },
      spec: {
        // The provisioner is idempotent; a retry is an explicit admin action
        // (FR-2.5), so let the cluster keep a couple of attempts and no more.
        backoffLimit: 2,
        ttlSecondsAfterFinished: 3600,
        template: {
          metadata: { labels: { ...labels, 'meridian.industry': env.DT_INDUSTRY_ID || '' } },
          spec: {
            restartPolicy: 'Never',
            containers: [{
              name: 'provision',
              image,
              command: ['python3', '/scripts/provision.py'],
              env,
              volumeMounts: [{ name: 'scripts', mountPath: '/scripts', readOnly: true }],
            }],
            volumes: [{ name: 'scripts', configMap: { name: config.SCRIPT_CONFIG_MAP } }],
          },
        },
      },
    }
  }

  function envFor (action, industryId, extra = []) {
    const base = [
      { name: 'DT_ACTION', value: action },
      { name: 'DT_SCOPE', value: 'industry' },
      { name: 'DT_INDUSTRY_ID', value: industryId },
      { name: 'DT_APPS_URL', value: config.DT_APPS_URL || '' },
      { name: 'DT_INSTANCE_HASH', value: config.DT_INSTANCE_HASH || '' },
      { name: 'DT_LOG_NAMESPACE', value: namespace },
      { name: 'DT_PLATFORM_TOKEN', valueFrom: { secretKeyRef: { name: config.DT_TOKEN_SECRET_NAME, key: config.DT_TOKEN_SECRET_KEY } } },
    ]
    return base.concat(extra)
  }

  async function podLogs (name, tailLines = 200) {
    try {
      const res = await k8sRequest('GET', `/api/v1/namespaces/${namespace}/pods?labelSelector=meridian-provisioning-job%3D${name}`)
      if (res.status !== 200) return `(pod lookup failed: ${res.status})`
      const items = (res.body && res.body.items) || []
      if (!items.length) return '(no pod yet)'
      const pod = items[0].metadata.name
      const logRes = await k8sRequest('GET', `/api/v1/namespaces/${namespace}/pods/${pod}/log?tailLines=${tailLines}`)
      return typeof logRes.body === 'string' ? logRes.body : JSON.stringify(logRes.body)
    } catch (err) {
      return `(log fetch failed: ${err.message})`
    }
  }

  function pollJob (name, industryId) {
    if (stopped || !enabled) return
    const started = Date.now()
    // Per-poll state: `alive` gates the loop; the timer handle goes into the
    // shared `timers` set so stop() can cancel it.
    const state = { alive: true, timer: null }
    const finish = () => {
      state.alive = false
      if (state.timer) {
        timers.delete(state.timer)
        clearTimeout(state.timer)
        state.timer = null
      }
    }
    const tick = async () => {
      if (stopped || !state.alive) return
      try {
        const res = await k8sRequest('GET', `/apis/batch/v1/namespaces/${namespace}/jobs/${name}`)
        const status = (res.body && res.body.status) || {}
        const succeeded = status.succeeded || 0
        const failed = status.failed || 0
        if (succeeded > 0) {
          finish()
          // The Job itself reports its structured result (rum_frontend_id);
          // this fallback only covers a Job that died before it could report.
          await safeSetStatus(industryId, { status: 'active', provisioning_log: 'provisioning job succeeded' })
          log('info', { event: 'provisioning_job', industry_id: industryId, job: name, result: 'succeeded' }, 'provisioning job succeeded')
          return
        }
        if (failed > 0) {
          finish()
          const tail = await podLogs(name)
          await safeSetStatus(industryId, { status: 'provisioning_failed', provisioning_log: tail.slice(-8000) })
          log('warn', { event: 'provisioning_job', industry_id: industryId, job: name, result: 'failed' }, 'provisioning job failed')
          return
        }
        if (Date.now() - started > pollTimeoutMs) {
          finish()
          log('warn', { event: 'provisioning_job', industry_id: industryId, job: name }, 'provisioning job polling timed out')
          return
        }
      } catch (err) {
        log('warn', { event: 'provisioning_job', industry_id: industryId, job: name, err: err.message }, 'provisioning job poll error')
      }
      if (state.alive && !stopped) {
        const t = setTimeout(tick, pollIntervalMs)
        state.timer = t
        timers.add(t)
      }
    }
    const first = setTimeout(tick, pollIntervalMs)
    state.timer = first
    timers.add(first)
  }

  async function safeSetStatus (industryId, fields) {
    if (!store) return
    try {
      await store.setProvisioningStatus(industryId, fields)
    } catch (err) {
      log('warn', { event: 'provisioning_status', industry_id: industryId, err: err.message }, 'could not record provisioning status')
    }
  }

  async function createOrReplace (name, env, image) {
    const job = buildJob(name, env, image)
    let res = await k8sRequest('POST', `/apis/batch/v1/namespaces/${namespace}/jobs`, job)
    if (res.status === 409) {
      // Same (industry, version) retried: replace the failed/old Job.
      await k8sRequest('DELETE', `/apis/batch/v1/namespaces/${namespace}/jobs/${name}?propagationPolicy=Background`)
      res = await k8sRequest('POST', `/apis/batch/v1/namespaces/${namespace}/jobs`, job)
    }
    if (res.status < 200 || res.status >= 300) {
      throw new Error(`k8s job create failed: HTTP ${res.status} ${JSON.stringify(res.body).slice(0, 300)}`)
    }
    return job
  }

  /**
   * FR-2.4: provision one industry — fires the industry-scope Job and polls it.
   * Never throws: a cluster hiccup must not fail the upload (the config is
   * already stored and serving; FR-2.5 keeps it marked for retry).
   */
  async function triggerProvision (industryId) {
    if (!enabled || stopped || !store) {
      log('info', { event: 'provisioning', industry_id: industryId, enabled }, 'provisioning launcher disabled — skipping Job')
      return false
    }
    try {
      const record = await store.getRecord(industryId)
      const name = jobName('prov', industryId)
      // The store keeps the parsed industry block as `config` (validator cfg).
      const industryBlock = (record.config && record.config.industry) || record.config || {}
      const provider = `meridian-${config.DT_INSTANCE_HASH || ''}.${industryId}`
      const env = envFor('provision', industryId, [
        { name: 'DT_INDUSTRY_CONFIG', value: JSON.stringify(industryBlock) },
        { name: 'DT_EVENT_PROVIDER', value: provider },
        { name: 'DT_RESULT_URL', value: `${config.INTERNAL_BASE_URL || ''}/internal/industries/${industryId}/provisioning-result` },
      ])
      if (record.rum_frontend_id) {
        env.push({ name: 'DT_RUM_FRONTEND_IDS', value: record.rum_frontend_id })
      }
      await createOrReplace(name, env, config.PROVISIONER_IMAGE)
      await safeSetStatus(industryId, { status: 'provisioning', provisioning_log: `job ${name} created` })
      pollJob(name, industryId)
      log('info', { event: 'provisioning_job', industry_id: industryId, job: name }, 'provisioning job started')
      return true
    } catch (err) {
      log('warn', { event: 'provisioning_job', industry_id: industryId, err: err.message }, 'could not start provisioning job')
      return false
    }
  }

  /**
   * FR-1.11 removal: delete the industry's Dynatrace objects. The RUM frontend
   * ids come from the record (the collection GET is 405 — frontends cannot be
   * listed), so the caller passes them before the row goes away.
   */
  async function triggerDelete (industryId, rumFrontendIds) {
    if (!enabled || stopped || !store) {
      log('info', { event: 'provisioning', industry_id: industryId, enabled }, 'provisioning launcher disabled — skipping delete Job')
      return false
    }
    try {
      const record = await store.get(industryId).catch(() => null)
      const name = jobName('deprov', industryId)
      // The caller passes the ids read before removal; the record may still
      // hold them (delete fired before the row disappeared) — dedupe.
      const ids = [...new Set(
        [rumFrontendIds, record && record.rum_frontend_id]
          .flatMap((v) => String(v || '').split(','))
          .map((s) => s.trim())
          .filter(Boolean),
      )]
      const env = envFor('delete', industryId, [])
      if (ids.length) env.push({ name: 'DT_RUM_FRONTEND_IDS', value: ids.join(',') })
      await createOrReplace(name, env, config.PROVISIONER_IMAGE)
      pollJob(name, industryId)
      log('info', { event: 'provisioning_job', industry_id: industryId, job: name, action: 'delete' }, 'deprovision job started')
      return true
    } catch (err) {
      log('warn', { event: 'provisioning_job', industry_id: industryId, err: err.message }, 'could not start deprovision job')
      return false
    }
  }

  function stop () {
    stopped = true
    for (const t of timers) clearTimeout(t)
    timers.clear()
  }

  return { triggerProvision, triggerDelete, stop, get enabled () { return enabled } }
}

module.exports = { createProvisioningLauncher }
