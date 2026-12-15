'use strict'

/**
 * Journey pool (FR-6.1: one generator loop set per loaded industry).
 *
 * The registry is rebuilt whenever the demo-config feed's industry set changes:
 * every loaded industry contributes the journeys its flows resolve to, each
 * dispatch runs with its own industry in context (FR-6.2/FR-3.3 -- the bot's
 * outbound calls carry X-Meridian-Industry), and a removal-state industry drops
 * out within one poll (AC-6). Demo Control's name-based toggles keep working:
 * an override keyed by flow name applies to every industry's entry with it.
 */

const config = require('../config')
const journeyDefinitions = require('../journeyDefinitions')
const { runGenericJourney, industryContext } = require('../genericJourney')

const chatbot = require('./chatbot')

const _overrides = {}

// Industry-agnostic: asks the assistant one of `industry.data.chatQuestions`.
// Lowest weight on purpose -- a thin, steady `meridian.chat` baseline for the
// llm-latency scenario at modest LLM cost. Named 'chatbot' because Demo
// Control's chat-traffic toggle looks it up by that name.
const CHATBOT_ENTRY = {
  name: 'chatbot', key: 'chatbot', weight: 5, industry: '', run: chatbot.run
}

/** @type {Array<{name: string, key: string, industry: string, weight: number, run: Function}>} */
let REGISTRY = []

// Every resolved definition comes from an industry's flow list, so it is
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
    .flatMap(e => Array(e.weight).fill({ name: e.name, run: e.run, industry: e.industry }))
}

let _pool = buildPool()

/** Rebuild the registry from the feed's current industry set (FR-4.4 swaps). */
function rebuildRegistry() {
  const entries = []
  for (const industry of config.loadedIndustries()) {
    const defs = journeyDefinitions.definitionsFor(
      config.industryConfigFor(industry), config.flowIdsFor(industry))
    for (const [key, def] of Object.entries(defs)) {
      entries.push({
        name: key,
        key: key,
        weight: def.weight,
        industry: industry,
        // FR-6.2: every dispatch runs with its industry in context, so the calls,
        // logs and Kafka messages it produces are tagged (FR-3).
        run: () => industryContext.runWithIndustry(industry, () => runGenericJourney(def))
      })
    }
  }
  entries.push(CHATBOT_ENTRY)
  REGISTRY = entries
  _pool = buildPool()
}

config.onIndustrySetChange(rebuildRegistry)
rebuildRegistry()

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
  // Names are the contract Demo Control toggles on; dedupe across industries.
  const seen = new Map()
  for (const entry of REGISTRY) {
    if (!seen.has(entry.name)) seen.set(entry.name, entry)
  }
  return [...seen.values()].map(e => ({
    name:    e.name,
    weight:  e.weight,
    enabled: isEnabled(e),
  }))
}

module.exports = { pickJourney, getJourney, setJourneyEnabled, listJourneys }