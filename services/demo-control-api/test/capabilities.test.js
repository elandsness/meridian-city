'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('fs')
const path = require('path')

const { DEFAULT_CAPABILITIES, loadCapabilities } = require('../src/failures/capabilities')

const file = path.resolve(__dirname, '..', '..', '..', 'helm', 'files', 'fault-capabilities.json')

test('built-in capability matrix equals helm/files/fault-capabilities.json', { skip: !fs.existsSync(file) && 'repo file not present' }, () => {
  const loaded = loadCapabilities(file)
  assert.deepEqual(Object.keys(loaded).sort(), Object.keys(DEFAULT_CAPABILITIES).sort())
  for (const [svc, caps] of Object.entries(DEFAULT_CAPABILITIES)) {
    assert.deepEqual([...loaded[svc]].sort(), [...caps].sort(), svc)
  }
})
