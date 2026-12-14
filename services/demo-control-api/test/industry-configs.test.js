'use strict'

/**
 * The REAL catalogs: helm/values.yaml (OOTB failures + city entities) deep-
 * merged with each values-<industry>.yaml overlay exactly like Helm does
 * (maps merge key-by-key, an explicit null deletes). Every catalog entry must
 * load; the OOTB business-exceptions failure must be available everywhere.
 *
 * Needs js-yaml, a direct dependency of this service (the validator module
 * src/industry-config-validator.js owns it) -- skipped where it isn't installed.
 */

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('fs')
const path = require('path')

const { Catalog } = require('../src/failures/catalog')
const { DEFAULT_CAPABILITIES } = require('../src/failures/capabilities')

const repo = path.resolve(__dirname, '..', '..', '..')
let yaml = null
try { yaml = require('js-yaml') } catch { /* skipped below */ }

function helmMerge (base, overlay) {
  if (overlay === null) return null
  if (!base || typeof base !== 'object' || Array.isArray(base) || typeof overlay !== 'object' || Array.isArray(overlay)) return overlay
  const out = { ...base }
  for (const [k, v] of Object.entries(overlay)) {
    if (v === null) delete out[k]
    else out[k] = k in base ? helmMerge(base[k], v) : v
  }
  return out
}

const OOTB = ['backend-slowdown', 'backend-error-spike', 'backend-exceptions', 'database-errors', 'database-outage',
  'business-exceptions', 'memory-leak', 'llm-latency', 'iot-sensor-anomaly']

const ALL_TARGETS = Object.fromEntries(Object.keys(DEFAULT_CAPABILITIES).map((s) => [s, `http://${s}:1`]))

const overlays = fs.existsSync(path.join(repo, 'helm'))
  ? fs.readdirSync(path.join(repo, 'helm')).filter((f) => /^values-.+\.yaml$/.test(f) && !/custom|dev|synthetic/.test(f))
  : []

for (const file of ['values.yaml', ...overlays]) {
  test(`${file}: every catalog failure resolves against the real industry config`, { skip: !yaml && 'js-yaml not installed (run npm ci in services/demo-control-api)' }, () => {
    const base = yaml.load(fs.readFileSync(path.join(repo, 'helm', 'values.yaml'), 'utf8')).industry
    const industry = file === 'values.yaml'
      ? base
      : helmMerge(base, yaml.load(fs.readFileSync(path.join(repo, 'helm', file), 'utf8')).industry)

    const catalog = new Catalog(industry, { targets: ALL_TARGETS, capabilities: DEFAULT_CAPABILITIES })
    assert.ok(catalog.exceptions.size > 0, 'industry declares at least one business exception')
    // With every service deployed, each failure must be usable -- except IoT ones
    // in an industry that has IoT switched off.
    const iotOff = industry.iot?.enabled === false
    for (const entry of catalog.list()) {
      assert.ok(entry.name && entry.id)
      if (entry.available) continue
      assert.ok(iotOff && entry.category === 'iot', `${entry.id} unavailable: ${entry.unavailable_reason}`)
    }
    for (const id of OOTB) assert.ok(catalog.has(id), `OOTB failure ${id} present`)
    assert.ok(!catalog.has('payment-processor-degradation') || file === 'values.yaml', 'city composite is nulled out by overlays')
  })
}
