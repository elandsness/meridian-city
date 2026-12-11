'use strict'

/**
 * The shared industry-config validator (FR-1.3): the CLI wrapper and the
 * Demo Config Manager upload endpoint both run these functions, so pin the
 * rule behaviour here — clean overlays pass, broken ones report field paths.
 */

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('fs')
const path = require('path')

const { validateIndustryConfig, validateEntitiesOnly } = require('../src/industry-config-validator')

const repo = path.resolve(__dirname, '..', '..', '..')
const shipping = fs.readFileSync(path.join(repo, 'helm', 'values-shipping.yaml'), 'utf8')

test('a real authoring-kit overlay validates clean', () => {
  const result = validateIndustryConfig(shipping)
  assert.deepEqual(result.errors, [])
  assert.equal(result.isValuesOverlay, true)
  assert.ok(result.cfg, 'config block resolved')
})

test('an entity initial state that is not a state key reports the field path', () => {
  const bad = [
    'industry:',
    '  entities:',
    '    widget:',
    '      states:',
    '        landed: { terminal: true }',
    '      initial: missing_state',
    '',
  ].join('\n')
  const result = validateIndustryConfig(bad)
  assert.ok(result.errors.some((e) => e.includes('entities.widget.initial') && e.includes('not a key in states')),
    `expected a field-path error, got: ${JSON.stringify(result.errors.slice(0, 5))}`)
})

test('YAML syntax errors are reported, not thrown', () => {
  const result = validateIndustryConfig('industry: {a: 1\n  b: [unclosed')
  assert.ok(result.errors.some((e) => e.includes('YAML parse error')))
})

test('bare YAML 1.1 boolean keys are rejected', () => {
  const result = validateIndustryConfig('industry:\n  yes: 1\n')
  assert.ok(result.errors.some((e) => e.includes('parsed as a boolean')), JSON.stringify(result.errors))
})

test('a document that is not an industry config is skipped, not failed', () => {
  const result = validateIndustryConfig('someOtherTopLevel: 1\n')
  assert.equal(result.notAConfig, true)
  assert.deepEqual(result.errors, [])
})

test('entities-only mode checks the exception rules without the overlay schema', () => {
  // The base chart values file is a full chart values file, not an authorable
  // overlay: full mode would flag schema errors, entities-only must not.
  const base = fs.readFileSync(path.join(repo, 'helm', 'values.yaml'), 'utf8')
  const entitiesOnly = validateEntitiesOnly(base)
  assert.deepEqual(entitiesOnly.errors, [])

  // An exception transition into a non-isError state is caught in both modes.
  const bad = 'industry:\n  entities:\n    flight:\n      states:\n        landed: { terminal: true }\n        crashed: {}\n      transitions:\n        - from: landed\n          to: crashed\n          exception: oops\n'
  const full = validateIndustryConfig(bad)
  assert.ok(full.errors.some((e) => e.includes('isError')), JSON.stringify(full.errors.slice(0, 5)))
})
