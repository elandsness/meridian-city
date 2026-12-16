'use strict'

/**
 * Chatbot Journey
 *
 * Simulates a citizen using the "Ask the City Assistant" AI chatbot.
 * Each run sends one message — creates a `meridian.chat` LLM span visible in
 * Dynatrace AI Observability.
 *
 * OFF by default: every run is a real, paid LLM call. Turn it on from Demo
 * Control's chat-traffic toggle (lasts until the pod restarts), or for every
 * deploy with trafficBot.config.scenarios.chatbot: true (SCENARIO_CHATBOT=true).
 * When on it runs at the lowest journey weight (see journeys/index.js), giving the
 * `llm-latency` scenario a steady `meridian.chat` baseline to deviate from.
 *
 * Step:
 *   1. Send chat message  (POST /api/v1/chat)
 */

const axios = require('axios')
const { randomUUID } = require('crypto')
const config = require('../config')
const data   = require('../data')
const { industryContext } = require('../genericJourney')

const client = axios.create({
  baseURL: config.TARGET_URL,
  timeout: 45_000, // LLM calls can be slow
  validateStatus: (s) => s < 500,
})
// R3 chat tagging: stamp X-Meridian-Industry from the dispatch context (the
// journeys pool wraps every chat run in the runtime default industry), so
// ai-service resolves the right persona and its spans/logs carry the industry.
industryContext.attachAxios(client)

async function run() {
  const sessionId = randomUUID()
  const message   = data.randomChatQuestion()

  const res = await client.post('/api/v1/chat', {
    session_id: sessionId,
    message,
  })

  if (res.status !== 200) {
    throw new Error(`chat returned ${res.status}`)
  }
}

module.exports = { run }
