'use strict'

/**
 * KafkaJS consumer for notification-service.
 *
 * Consumes exactly one topic: the industry-agnostic entity-events topic
 * (KAFKA_TOPIC_ENTITY_EVENTS, provisioned by Helm from kafka.topics.entityEvents).
 *
 * This service knows nothing about entity types, states, or industries. The
 * entity engine renders each notification's `title`/`body` from the industry
 * config (`entities.<type>.states.<state>.notification`) before publishing,
 * so a message is simply:
 *   - pushed to the in-memory SSE ring buffer (ops feed), and
 *   - inserted into the owner's inbox when it has an `owner_id`.
 * Events without a `title` (plain lifecycle signals, e.g. workflow-service's)
 * are ignored.
 *
 * Startup is non-fatal: if Kafka is unreachable the service still starts and
 * serves the REST endpoints.
 */

const { Kafka, logLevel } = require('kafkajs')
const { push } = require('./notifications')
const { insert } = require('./messages')

const KAFKA_BROKERS = (process.env.KAFKA_BOOTSTRAP_SERVERS || 'kafka:9092').split(',')
const GROUP_ID = 'notification-service'
const ENTITY_EVENTS_TOPIC = process.env.KAFKA_TOPIC_ENTITY_EVENTS || 'entity.events'

const TONE_SEVERITY = { red: 'error', orange: 'warning', amber: 'warning' }

/**
 * Turn one entity-events payload into an SSE notification + inbox message.
 * Pure apart from the injected sinks, so it's unit-testable without Kafka.
 */
async function handleEntityEvent (payload, sinks = { push, insert }) {
  if (!payload || !payload.title) return false
  const type = payload.event_type || 'info'
  sinks.push({
    type,
    severity: TONE_SEVERITY[payload.tone] || 'info',
    title: payload.title,
    message: payload.body || '',
    metadata: payload,
  })
  if (payload.owner_id) {
    await sinks.insert({
      ownerId: payload.owner_id,
      type,
      title: payload.title,
      body: payload.body || '',
      metadata: payload,
    })
  }
  return true
}

let consumer = null
let _started = false

async function start () {
  if (_started) return
  _started = true

  try {
    const kafka = new Kafka({
      clientId: GROUP_ID,
      brokers: KAFKA_BROKERS,
      logLevel: logLevel.WARN,
      retry: { initialRetryTime: 3000, retries: 20 },
    })
    consumer = kafka.consumer({ groupId: GROUP_ID })
    await consumer.connect()
    await consumer.subscribe({ topics: [ENTITY_EVENTS_TOPIC], fromBeginning: false })

    await consumer.run({
      eachMessage: async ({ topic, message }) => {
        let payload
        try {
          payload = JSON.parse(message.value.toString())
        } catch {
          return // skip unparseable messages
        }
        try {
          await handleEntityEvent(payload)
        } catch (err) {
          console.error(JSON.stringify({ level: 'error', msg: 'notification push failed', topic, error: err.message }))
        }
      },
    })

    console.log(JSON.stringify({ level: 'info', msg: 'Kafka consumer started', topics: [ENTITY_EVENTS_TOPIC] }))
  } catch (err) {
    console.error(JSON.stringify({ level: 'error', msg: 'Kafka consumer start failed (will not retry)', error: err.message }))
    _started = false
  }
}

async function stop () {
  try {
    if (consumer) await consumer.disconnect()
  } catch {
    // ignore disconnect errors on shutdown
  }
}

module.exports = { start, stop, handleEntityEvent }
