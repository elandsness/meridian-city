'use strict'

// FR-4.3/FR-6.1/AC-6/FR-3.3: traffic-bot drives one journey set per loaded
// industry, drops a removed industry within one poll, and stamps every
// dispatch with the industry header. Env is read at require time, so set it
// before requiring config (each test file is its own process under node --test).

process.env.INDUSTRY_CONFIG = JSON.stringify({
  id: 'city',
  dynatrace: { flows: ['city-journey'] },
  entities: { city_journey: { displayName: 'City Journey', initial: 'new' } }
})
process.env.INDUSTRY_FEED_POLL_MS = '50'

const { test } = require('node:test')
const assert = require('node:assert')
const http = require('node:http')

const CITY_CFG = { id: 'city', dynatrace: { flows: ['city-journey'] }, entities: { city_journey: { displayName: 'City Journey', initial: 'new' } } }
const SHIP_CFG = { id: 'ship', dynatrace: { flows: ['ship-journey'] }, entities: { ship_journey: { displayName: 'Ship Journey', initial: 'new' } } }

const row = (id, status, cfg) => ({ industry_id: id, is_default: false, status, config: cfg })
const page = (version, rows) => JSON.stringify({ config_version: version, default_industry_id: 'city', industries: rows })
const sleep = ms => new Promise(r => setTimeout(r, ms))

test('feed on: per-industry journeys load, removal drops them, dispatch is tagged', async () => {
  let feedBody = page(1, [row('city', 'active', CITY_CFG), row('ship', 'active', SHIP_CFG)])
  const seenHeaders = []
  const server = http.createServer((req, res) => {
    if (req.url.startsWith('/internal/industries')) {
      res.writeHead(200, { 'Content-Type': 'application/json' }).end(feedBody)
      return
    }
    // Journey dispatch sink: record the industry header, succeed everything.
    seenHeaders.push(req.headers['x-meridian-industry'] || null)
    res.writeHead(200, { 'Content-Type': 'application/json' }).end('{}')
  })
  // Fixed port so DEMO_CONTROL_URL is known before config.js is required.
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(39999, '127.0.0.1', resolve)
  })

  try {
    process.env.DEMO_CONTROL_URL = 'http://127.0.0.1:39999/internal/industries'
    process.env.TARGET_URL = 'http://127.0.0.1:39999'
    const config = require('../src/config')
    const journeys = require('../src/journeys')

    // Wait for the poller to land the first page.
    for (let i = 0; i < 200 && !config.loadedIndustries().includes('ship'); i++) await sleep(25)
    assert.ok(config.loadedIndustries().includes('city') && config.loadedIndustries().includes('ship'),
      `both industries loaded, got ${config.loadedIndustries()}`)
    assert.deepStrictEqual(config.flowIdsFor('ship'), ['ship-journey'])

    // Dispatch carries the industry header (FR-3.3): run every journey once.
    // (chatbot is industry-agnostic by design -- skip it here.)
    for (const entry of journeys.listJourneys()) {
      if (entry.name === 'chatbot') continue
      const j = journeys.getJourney(entry.name)
      if (j) await j.run().catch(() => {})
    }
    assert.ok(seenHeaders.length > 0, 'dispatches reached the sink')
    assert.ok(seenHeaders.every(h => h === 'city' || h === 'ship'),
      `every dispatch is industry-tagged, saw ${JSON.stringify(seenHeaders)}`)
    assert.ok(seenHeaders.includes('ship') && seenHeaders.includes('city'),
      'both industries produced tagged traffic')

    // Removal: the ship row goes to removing -> its journeys drop within one poll.
    feedBody = page(2, [row('city', 'active', CITY_CFG), row('ship', 'removing', SHIP_CFG)])
    for (let i = 0; i < 200 && config.loadedIndustries().includes('ship'); i++) await sleep(25)
    assert.deepStrictEqual(config.loadedIndustries(), ['city'], 'the removed industry dropped out (AC-6)')
    assert.deepStrictEqual(journeys.listJourneys().map(j => j.name).sort().filter(n => n !== 'chatbot'),
      ['city-journey'], 'the removed industry\'s journeys left the pool')
  } finally {
    server.close()
  }
})