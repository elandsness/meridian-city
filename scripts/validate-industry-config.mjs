#!/usr/bin/env node
// Thin CLI wrapper — the rules live in
// services/demo-control-api/src/industry-config-validator.js so the running
// server (FR-1.3: "Validation runs on the server, using the same rules as
// scripts/validate-industry-config.mjs") and this CLI enforce ONE source.
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const { validateIndustryConfig, validateEntitiesOnly } = require('../services/demo-control-api/src/industry-config-validator.js')

const entitiesOnly = process.argv.includes('--entities-only')
const files = process.argv.slice(2).filter((a) => a !== '--entities-only')
if (files.length === 0) { process.exit(2) }

let failures = 0
for (const file of files) {
  const rawText = readFileSync(file, 'utf8')
  const result = entitiesOnly ? validateEntitiesOnly(rawText) : validateIndustryConfig(rawText)
  if (result.notAConfig) continue // same silent skip the standalone validator had
  if (result.errors.length) {
    result.errors.forEach((err) => console.error(`✗ ${file}: ${err}`))
    failures++
  } else {
    console.log(`✓ ${file} ${entitiesOnly ? 'entities valid' : 'valid'}`)
  }
}
process.exit(failures ? 1 : 0)
