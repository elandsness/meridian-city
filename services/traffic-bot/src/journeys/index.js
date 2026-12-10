'use strict'

const { JOURNEY_DEFINITIONS } = require('../journeyDefinitions')
const { runGenericJourney } = require('../genericJourney')

const chatbot = require('./chatbot')

const REGISTRY = [
  ...Object.entries(JOURNEY_DEFINITIONS).map(([key, def]) => ({
    name: key,
    key: key,
    weight: def.weight,
    run: () => runGenericJourney(def)
  })),
  // Industry-agnostic: asks the assistant one of `industry.data.chatQuestions`.
  // Lowest weight on purpose -- a thin, steady `meridian.chat` baseline for the
  // llm-latency scenario at modest LLM cost. Named 'chatbot' because Demo
  // Control's chat-traffic toggle looks it up by that name.
  { name: 'chatbot', key: 'chatbot', weight: 5, run: chatbot.run },
]

const _overrides = {}

// Every resolved definition comes from the active industry's flow list, so it is
// on by default; Demo Control can toggle individual journeys off/on.
function isEnabled(entry) {
  if (entry.key in _overrides) return _overrides[entry.key]
  // Chat traffic calls a real, paid LLM API: OFF unless explicitly opted in
  // (trafficBot.config.scenarios.chatbot -> SCENARIO_CHATBOT=true) or switched on
  // from Demo Control. Runtime toggles are in-memory, so a restart is OFF again.
  if (entry.key === 'chatbot') return process.env.SCENARIO_CHATBOT === 'true'
  return true
}

function buildPool() {
  return REGISTRY
    .filter(isEnabled)
    .flatMap(e => Array(e.weight).fill({ name: e.name, run: e.run }))
}

let _pool = buildPool()

function pickJourney() {
  if (_pool.length === 0) return null
  return _pool[Math.floor(Math.random() * _pool.length)]
}

function getJourney(nameOrKey) {
  const entry = REGISTRY.find(e => e.name === nameOrKey || e.key === nameOrKey)
  if (!entry) return null
  return { name: entry.name, run: entry.run }
}

function setJourneyEnabled(nameOrKey, enabled) {
  const entry = REGISTRY.find(e => e.name === nameOrKey || e.key === nameOrKey)
  if (!entry) return null
  _overrides[entry.key] = Boolean(enabled)
  _pool = buildPool()
  return { name: entry.name, key: entry.key, enabled: _overrides[entry.key] }
}

function listJourneys() {
  return REGISTRY.map(e => ({
    name:    e.name,
    weight:  e.weight,
    enabled: isEnabled(e),
  }))
}

module.exports = { pickJourney, getJourney, setJourneyEnabled, listJourneys }
