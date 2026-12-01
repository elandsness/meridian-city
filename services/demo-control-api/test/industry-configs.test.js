'use strict'

/**
 * The REAL catalogs: helm/values.yaml (OOTB failures + city entities) deep-
 * merged with each values-<industry>.yaml overlay exactly like Helm does
 * (maps merge key-by-key, an explicit null deletes). Every catalog entry must
 * load; the OOTB business-exceptions failure must be available everywhere.
 *
 * Needs js-yaml, which lives in scripts/node_modules (the validator's deps) --
 * skipped where that isn't installed.
 */

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('fs')
const path = require('path')

const { Catalog } = require('../src/failures/catalog')
const { DEFAULT_CAPABILITIES } = require('../src/failures/capabilities')

const repo = path.resolve(__dirname, '..', '..', '..')
let yaml = null
try { yaml = require(path.join(repo, 'scripts', 'node_modules', 'js-yaml')) } catch { /* skipped below */ }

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

const ALL_TARGETS = Object.fromEntries(Object.keys(DEFAULT_CAPABILITIES).map((s) => [s, `http://${s}:1`]))

const overlays = fs.existsSync(path.join(repo, 'helm'))
  ? fs.readdirSync(path.join(repo, 'helm')).filter((f) => /^values-.+\.yaml$/.test(f) && !/custom|dev|synthetic/.test(f))
  : []

for (const file of ['values.yaml', ...overlays]) {
  test(`${file}: failure catalog loads and business exceptions are available`, { skip: !yaml && 'js-yaml not installed (run npm ci in scripts/)' }, () => {
    const base = yaml.load(fs.readFileSync(path.join(repo, 'helm', 'values.yaml'), 'utf8')).industry
    const industry = file === 'values.yaml'
      ? base
      : helmMerge(base, yaml.load(fs.readFileSync(path.join(repo, 'helm', file), 'utf8')).industry)

    const catalog = new Catalog(industry, { targets: ALL_TARGETS, capabilities: DEFAULT_CAPABILITIES })
    assert.ok(catalog.exceptions.size > 0, 'industry declares at least one business exception')
    for (const entry of catalog.list()) {
      assert.ok(entry.name && entry.id)
      if (entry.id === 'business-exceptions') assert.equal(entry.available, true, entry.unavailable_reason)
    }
    assert.ok(catalog.has('business-exceptions'))
  })
}
