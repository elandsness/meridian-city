'use strict'

const { test } = require('node:test')
const assert = require('node:assert')
const { handleEntityEvent } = require('../src/kafka')

function sinks () {
  const pushed = []
  const inserted = []
  return { pushed, inserted, push: (n) => pushed.push(n), insert: async (m) => inserted.push(m) }
}

test('owned notify event → SSE push + inbox message, copy taken verbatim from payload', async () => {
  const s = sinks()
  const handled = await handleEntityEvent({
    event_type: 'widget.shipped',
    owner_id: 'id-1',
    industry_id: 'city',
    tone: 'green',
    title: 'Your widget shipped',
    body: 'Widget w-1 is on its way.',
  }, s)
  assert.strictEqual(handled, true)
  assert.strictEqual(s.pushed.length, 1)
  assert.deepStrictEqual(
    { ownerId: s.inserted[0].ownerId, type: s.inserted[0].type, title: s.inserted[0].title, body: s.inserted[0].body },
    { ownerId: 'id-1', type: 'widget.shipped', title: 'Your widget shipped', body: 'Widget w-1 is on its way.' },
  )
  // FR-3.3: the producer-stamped industry_id reaches both sinks via the
  // metadata passthrough (entity-engine EntityKafkaPublisherTest pins the
  // producer side; this pins the consumer side).
  assert.strictEqual(s.pushed[0].metadata.industry_id, 'city')
  assert.strictEqual(s.inserted[0].metadata.industry_id, 'city')
})

test('unowned event → SSE push only, no inbox insert', async () => {
  const s = sinks()
  await handleEntityEvent({ event_type: 'x.y', owner_id: null, tone: 'red', title: 'T', body: 'B' }, s)
  assert.strictEqual(s.pushed.length, 1)
  assert.strictEqual(s.pushed[0].severity, 'error')
  assert.strictEqual(s.inserted.length, 0)
})

test('lifecycle signal without title is ignored', async () => {
  const s = sinks()
  const handled = await handleEntityEvent({ event_type: 'work_order.created', owner_id: 'id-1' }, s)
  assert.strictEqual(handled, false)
  assert.strictEqual(s.pushed.length + s.inserted.length, 0)
})
