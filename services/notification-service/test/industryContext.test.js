// GENERATED from libs/industry-context/node/industryContext.test.js -- edit there, then run scripts/sync-industry-context.sh
'use strict'


const test = require('node:test')
const assert = require('node:assert/strict')
const { createIndustryContext, HEADER } = require('../src/industryContext')

test('context: currentIndustry tracks runWithIndustry and restores', () => {
  const industry = createIndustryContext()
  assert.equal(industry.currentIndustry(), null)
  industry.runWithIndustry('shipping', () => {
    assert.equal(industry.currentIndustry(), 'shipping')
    industry.runWithIndustry('airport', () => {
      assert.equal(industry.currentIndustry(), 'airport')
    })
    assert.equal(industry.currentIndustry(), 'shipping')
  })
  assert.equal(industry.currentIndustry(), null)
})

test('context: empty/null ids leave the context untagged', () => {
  const industry = createIndustryContext()
  industry.runWithIndustry('', () => assert.equal(industry.currentIndustry(), null))
  industry.runWithIndustry(null, () => assert.equal(industry.currentIndustry(), null))
})

test('headers: resolveFromHeaders prefers the request header over the default', () => {
  const industry = createIndustryContext({ defaultIndustry: 'shipping' })
  assert.equal(industry.resolveFromHeaders({ [HEADER]: 'airport' }), 'airport')
  assert.equal(industry.resolveFromHeaders({}), 'shipping')
  assert.equal(industry.resolveFromHeaders(null), 'shipping')
  const none = createIndustryContext()
  assert.equal(none.resolveFromHeaders({}), null)
})

test('kafka: kafkaHeaders/industryFromKafkaHeaders round-trip', () => {
  const industry = createIndustryContext()
  const headers = industry.kafkaHeaders('shipping')
  assert.ok(Buffer.isBuffer(headers[HEADER]))
  assert.equal(industry.industryFromKafkaHeaders(headers), 'shipping')
  assert.deepEqual(industry.kafkaHeaders(null), {})
  assert.equal(industry.industryFromKafkaHeaders(null), null)
  // With an industry in context, kafkaHeaders() picks it up automatically.
  industry.runWithIndustry('airport', () => {
    assert.equal(industry.industryFromKafkaHeaders(industry.kafkaHeaders()), 'airport')
  })
})

test('kafka: withKafkaIndustry runs the handler with the message industry', () => {
  const industry = createIndustryContext()
  const headers = { [HEADER]: Buffer.from('banking') }
  let seen = null
  industry.withKafkaIndustry(headers, () => { seen = industry.currentIndustry() })
  assert.equal(seen, 'banking')
  // Outside, nothing leaks.
  assert.equal(industry.currentIndustry(), null)
  // A message without the header runs untagged.
  industry.withKafkaIndustry({}, () => assert.equal(industry.currentIndustry(), null))
})

test('axios: attachAxios adds the header from context only', async () => {
  const industry = createIndustryContext()
  const seen = []
  const client = industry.attachAxios({
    interceptors: { request: { use: (fulfilled) => seen.push(fulfilled) } },
  })
  assert.equal(client.__industryAttached, true)
  // Double-attach is a no-op.
  industry.attachAxios(client)
  const fulfilled = seen[0]
  const config = { headers: {} }
  fulfilled(config)
  assert.equal(config.headers[HEADER], undefined)
  industry.runWithIndustry('shipping', () => {
    const c = { headers: {} }
    fulfilled(c)
    assert.equal(c.headers[HEADER], 'shipping')
  })
})