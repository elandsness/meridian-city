'use strict'

/**
 * R3 boot-seeding gate: with DEMO_CONTROL_URL set, the demo-config feed is the
 * only source of truth -- loadedIndustries() stays empty until the first
 * successful poll, so an industry purged while demo-control was down/unreachable
 * can never resurrect (and an answered-but-empty feed legitimately drives
 * nothing). Feed mode OFF keeps the install-time fallback (FR-4.6).
 */

process.env.NODE_ENV = 'test'
process.env.DEMO_CONTROL_URL = 'http://127.0.0.1:1' // unreachable: connection refused
process.env.INDUSTRY_FEED_POLL_MS = '200'
process.env.INDUSTRY_CONFIG = JSON.stringify({ id: 'city' })

const { test } = require('node:test')
const assert = require('node:assert')
const config = require('../src/config')

test('feed mode on: generation is gated until the first successful poll', () => {
  assert.deepStrictEqual(config.loadedIndustries(), [])
})

test('feed mode on: defaultIndustry falls back to the install-time id', () => {
  assert.strictEqual(config.defaultIndustry(), 'city')
})