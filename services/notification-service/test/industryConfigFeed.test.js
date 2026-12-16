// GENERATED from libs/industry-context/node/industryConfigFeed.test.js -- edit there, then run scripts/sync-industry-context.sh
'use strict'

// FR-4.3/4.4/4.6: the Node feed client swaps snapshots on version change and
// never loses the last good one. Mirrors IndustryConfigFeedTest (Java/Go).

const { test } = require('node:test')
const assert = require('node:assert')
const { createIndustryConfigFeed, httpFetcher, parsePage } = require('../src/industryConfigFeed')

const PAGE = JSON.stringify({
  config_version: 7,
  default_industry_id: 'city',
  industries: [
    { industry_id: 'city', is_default: true, status: 'active', config: { a: 1 } },
    { industry_id: 'airport', is_default: false, status: 'active', config: { a: 2 } },
    { industry_id: 'blank', is_default: false, status: 'active' }
  ]
})

test('parsePage reads the feed contract', () => {
  const snap = parsePage(PAGE)
  assert.strictEqual(snap.version, 7)
  assert.strictEqual(snap.defaultIndustryId, 'city')
  assert.strictEqual(Object.keys(snap.industries).length, 3)
  assert.strictEqual(snap.industries.city.isDefault, true)
  assert.deepStrictEqual(snap.industries.airport.config, { a: 2 })
  assert.strictEqual(snap.industries.blank.config, null)
})

test('poll swaps only on version change and survives failures', async () => {
  let calls = 0
  let served = 0
  const fetcher = async () => {
    calls += 1
    if (calls <= 2) throw new Error('feed down')
    served += 1
    if (served === 1) return parsePage(PAGE)
    return null // unchanged
  }
  const seen = []
  const feed = createIndustryConfigFeed({ fetcher, onSnapshot: s => seen.push(s.version) })
  await feed.pollOnce()
  await feed.pollOnce()
  assert.strictEqual(feed.snapshot().version, 0, 'failed polls keep the last good snapshot')
  await feed.pollOnce()
  assert.strictEqual(feed.snapshot().version, 7, 'a changed version swaps the snapshot')
  assert.deepStrictEqual(Object.keys(feed.snapshot().industries).sort(), ['airport', 'blank', 'city'])
  await feed.pollOnce()
  assert.strictEqual(feed.snapshot().version, 7, 'unchanged polls do not churn')
  assert.deepStrictEqual(seen, [7], 'onSnapshot fires exactly on the change')
  feed.close()
})

test('httpFetcher handles 304, 200 and errors against a real server', async () => {
  const http = require('node:http')
  let hits = 0
  const server = http.createServer((req, res) => {
    hits += 1
    const url = new URL(req.url, 'http://x')
    assert.strictEqual(url.searchParams.get('since_version'), '0')
    if (hits === 1) {
      res.writeHead(304).end()
      return
    }
    res.writeHead(200, { 'Content-Type': 'application/json' }).end(PAGE)
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  try {
    const fetcher = httpFetcher(`http://127.0.0.1:${server.address().port}/internal/industries`)
    const unchanged = await fetcher(0)
    assert.strictEqual(unchanged, null, '304 means unchanged')
    const snap = await fetcher(0)
    assert.strictEqual(snap.version, 7)
  } finally {
    server.close()
  }

  const bad = http.createServer((_req, res) => res.writeHead(500).end())
  await new Promise(resolve => bad.listen(0, '127.0.0.1', resolve))
  try {
    await assert.rejects(httpFetcher(`http://127.0.0.1:${bad.address().port}/internal/industries`)(0),
      /HTTP 500/, '500 surfaces as an error (poller keeps last good)')
  } finally {
    bad.close()
  }
})