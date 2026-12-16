'use strict'

// FR-4.3 feed mode OFF (DEMO_CONTROL_URL unset): the install-time env industry
// is the only one loaded -- the pre-Phase-2 behaviour must be preserved exactly.
// Env is read at require time, so set it before requiring config (each test
// file is its own process under node --test).

process.env.DEMO_CONTROL_URL = ''
process.env.INDUSTRY_CONFIG = JSON.stringify({
  id: 'city',
  dynatrace: { flows: ['city-journey'] },
  entities: { city_journey: { displayName: 'City Journey', initial: 'new' } }
})

const { test } = require('node:test')
const assert = require('node:assert')

const config = require('../src/config')
const journeyDefinitions = require('../src/journeyDefinitions')
const journeys = require('../src/journeys')

test('feed off: the install-time env industry is the only one loaded', () => {
  assert.deepStrictEqual(config.loadedIndustries(), ['city'])
  assert.deepStrictEqual(config.flowIdsFor('city'), ['city-journey'])
  assert.strictEqual(config.industryConfigFor('city').id, 'city')
  assert.strictEqual(config.industryConfigFor('nope'), null)

  const defs = journeyDefinitions.definitionsFor(config.industryConfigFor('city'), config.flowIdsFor('city'))
  assert.deepStrictEqual(Object.keys(defs), ['city-journey'])

  const names = journeys.listJourneys().map(j => j.name).sort()
  assert.ok(names.includes('city-journey'), `env journey resolved, got ${names}`)
})