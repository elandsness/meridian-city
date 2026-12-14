'use strict'

/**
 * Industry-config validation rules (FR-1.3).
 *
 * This module is the single source of truth for what makes a valid industry
 * config: the JSON schema (docs/industry-config.schema.json, copied next to
 * this file so it ships inside the service image) plus the semantic checks the
 * CLI scripts/validate-industry-config.mjs has always enforced. The CLI is a
 * thin wrapper around it, and the Demo Config Manager upload endpoint runs the
 * same functions — the server and the CLI can never drift.
 *
 * Fault capabilities come from ./failures/capabilities (mounted configmap in
 * the cluster, built-in fallback locally), NOT from a repo path, so the module
 * works inside the service image.
 */

const path = require('path')
const yaml = require('js-yaml')
const Ajv2020 = require('ajv/dist/2020')
const { loadCapabilities } = require('./failures/capabilities')

const schema = JSON.parse(require('fs').readFileSync(path.join(__dirname, 'industry-config.schema.json'), 'utf8'))
const ajv = new Ajv2020({ allErrors: true, strict: false })
const validateSchema = ajv.compile(schema)

const YAML_1_1_BOOL_KEY_RE = /(^|[ \t,])(y|Y|yes|Yes|YES|n|N|no|No|NO|on|On|ON|off|Off|OFF)[ \t]*:/g
function checkYamlBooleanKeys (rawText) {
  const errors = []
  const lines = rawText.split('\n')
  lines.forEach((line, i) => {
    // Comment lines can't create keys (e.g. "# Default OFF: ..." in values.yaml).
    if (line.trimStart().startsWith('#')) return
    YAML_1_1_BOOL_KEY_RE.lastIndex = 0
    let m; while ((m = YAML_1_1_BOOL_KEY_RE.exec(line))) {
      errors.push(`line ${i + 1}: bare key "${m[1]}:" is parsed as a boolean by Helm`)
    }
  })
  return errors
}

function checkEntities (entities) {
  const errors = []
  if (!entities || typeof entities !== 'object') return errors
  const entityIds = new Set(Object.keys(entities).filter((id) => entities[id] !== null))
  for (const [entityId, def] of Object.entries(entities)) {
    if (def === null) continue
    const states = def.states ? Object.keys(def.states) : []
    const stateSet = new Set(states)
    if (def.initial && !stateSet.has(def.initial)) errors.push(`entities.${entityId}.initial "${def.initial}" is not a key in states`)
    if (states.length && !states.some((s) => def.states[s]?.terminal)) errors.push(`entities.${entityId}.states has no terminal:true state`)
    for (const [i, t] of (def.transitions || []).entries()) {
      if (t.from && !stateSet.has(t.from)) errors.push(`entities.${entityId}.transitions[${i}].from "${t.from}" is not a key in states`)
      if (t.to && !stateSet.has(t.to)) errors.push(`entities.${entityId}.transitions[${i}].to "${t.to}" is not a key in states`)
    }
    errors.push(...checkExceptionTransitions(entityId, def))
    for (const [fieldId, field] of Object.entries(def.fields || {})) {
      if (field.type === 'ref' && field.entity && !entityIds.has(field.entity)) errors.push(`entities.${entityId}.fields.${fieldId}.entity "${field.entity}" is not a key in entities`)
    }
    errors.push(...checkLinkOnCreate(entityId, def, entities, entityIds))
  }
  return errors
}

// linkOnCreate: a link that can never resolve makes every create of that type
// fail at runtime (an empty flow, no hint why), so catch it here. Omitting
// filter.stateNotIn is fine -- the engine then excludes the target's terminal
// states (link only to something still in flight).
function checkLinkOnCreate (entityId, def, entities, entityIds) {
  const errors = []
  for (const [refField, link] of Object.entries(def.linkOnCreate || {})) {
    const where = `entities.${entityId}.linkOnCreate.${refField}`
    const target = link?.query?.entity
    if (!target) { errors.push(`${where} needs query.entity (the entity type to link to)`); continue }
    if (!entityIds.has(target)) { errors.push(`${where}.query.entity "${target}" is not a key in entities (nulled out or never defined?)`); continue }
    const stateNotIn = link.query.filter?.stateNotIn
    if (stateNotIn === undefined) continue
    if (!Array.isArray(stateNotIn)) { errors.push(`${where}.query.filter.stateNotIn must be a list of state names`); continue }
    const targetStates = new Set(Object.keys(entities[target]?.states || {}))
    for (const s of stateNotIn) {
      if (!targetStates.has(s)) errors.push(`${where}.query.filter.stateNotIn "${s}" is not a state of "${target}"`)
    }
  }
  return errors
}

// Business exceptions. An `exception: <name>` transition fires ONLY while a
// failure targets it (0% otherwise), so it must (a) lead into an isError state
// and (b) be declared before any unconditional sibling with the same `from` --
// the engine takes the first match in declared order, so an exception listed
// after an unconditional branch can never fire.
function checkExceptionTransitions (entityId, def) {
  const errors = []
  const transitions = def.transitions || []
  for (const [i, t] of transitions.entries()) {
    const where = `entities.${entityId}.transitions[${i}]`
    if (t.when && Object.prototype.hasOwnProperty.call(t.when, 'faultGate')) {
      errors.push(`${where} uses 'when.faultGate' (removed) -- replace with 'exception: ${t.when.faultGate}' if "${t.to}" is an isError state (it then fires only while a failure targets it), otherwise keep just 'when: { probability: ... }'`)
    }
    if (!t.exception) continue
    if (!def.states?.[t.to]?.isError) {
      errors.push(`${where} declares exception "${t.exception}" but its target state "${t.to}" is not isError: true`)
    }
    const shadow = transitions.findIndex((o, j) => j < i && o.from === t.from && !o.exception &&
      !!o.userTriggerable === !!t.userTriggerable &&
      (!t.userTriggerable || (o.label ?? o.to) === (t.label ?? t.to)) &&
      (!o.when || Object.keys(o.when).length === 0))
    if (shadow !== -1) {
      errors.push(`${where} exception "${t.exception}" is declared after the unconditional transition [${shadow}] from "${t.from}" and can never fire -- move it before its success sibling`)
    }
  }
  return errors
}

// Exception names are how a failure targets a step, so they must be unique
// across the whole industry (not just per entity).
function checkExceptionNameUniqueness (entities) {
  const errors = []
  const seen = new Map()
  for (const [entityId, def] of Object.entries(entities || {})) {
    if (!def) continue
    for (const [i, t] of (def.transitions || []).entries()) {
      if (!t.exception) continue
      const here = `entities.${entityId}.transitions[${i}]`
      if (seen.has(t.exception)) errors.push(`${here} reuses exception name "${t.exception}" (first declared at ${seen.get(t.exception)}) -- exception names must be unique across the industry`)
      else seen.set(t.exception, here)
    }
  }
  return errors
}

// Failure catalog cross-references: targets/types against the fault capability
// matrix, "$param" references, exception names, step order and dtEvents.
const AUTO_TARGET_TYPES = new Set(['business_exception', 'iot_anomaly'])
const PARAM_REF = /^\$([A-Za-z_][A-Za-z0-9_]*)$/
const paramRef = (v) => (typeof v === 'string' && PARAM_REF.exec(v)?.[1]) || null

function collectParamRefs (value, out = []) {
  const ref = paramRef(value)
  if (ref) out.push(ref)
  else if (Array.isArray(value)) value.forEach((v) => collectParamRefs(v, out))
  else if (value && typeof value === 'object') Object.values(value).forEach((v) => collectParamRefs(v, out))
  return out
}

function stableKey (value) {
  if (value === null || value === undefined) return ''
  if (Array.isArray(value)) return `[${value.map(stableKey).join(',')}]`
  if (typeof value === 'object') {
    return `{${Object.keys(value).filter((k) => value[k] != null).sort().map((k) => `${k}:${stableKey(value[k])}`).join(',')}}`
  }
  return JSON.stringify(value)
}

function checkFailures (cfg) {
  const errors = []
  const catalog = cfg.failures?.catalog
  if (!catalog || typeof catalog !== 'object') return errors
  const FAULT_CAPABILITIES = loadCapabilities()
  const exceptionNames = new Set()
  for (const def of Object.values(cfg.entities || {})) {
    for (const t of def?.transitions || []) if (t?.exception) exceptionNames.add(t.exception)
  }
  const knownServices = Object.keys(FAULT_CAPABILITIES)

  for (const [id, def] of Object.entries(catalog)) {
    if (def === null) continue
    const where = `failures.catalog.${id}`
    if (!/^[a-z][a-z0-9-]*$/.test(id)) errors.push(`${where}: failure ids must be kebab-case`)
    const params = new Map((def.params || []).map((p) => [p.name, p]))

    for (const p of def.params || []) {
      const pw = `${where}.params.${p.name}`
      if ((p.type ?? 'number') === 'number') {
        if (typeof p.min === 'number' && typeof p.max === 'number' && p.min > p.max) errors.push(`${pw}: min > max`)
        if (typeof p.default === 'number' && ((typeof p.min === 'number' && p.default < p.min) || (typeof p.max === 'number' && p.default > p.max))) {
          errors.push(`${pw}: default ${p.default} is outside [${p.min}, ${p.max}]`)
        }
      } else {
        if (!p.options && !p.optionsFrom) errors.push(`${pw}: a select needs options or optionsFrom`)
        if (Array.isArray(p.options) && p.default != null && !p.options.includes(String(p.default))) errors.push(`${pw}: default "${p.default}" is not one of its options`)
      }
    }

    let lastAt = -1
    for (const [si, step] of (def.steps || []).entries()) {
      const sw = `${where}.steps[${si}]`
      const at = step?.at ?? 0
      if (at < lastAt) errors.push(`${sw}: steps must be in ascending order of \`at\` (${at} after ${lastAt})`)
      lastAt = at
      const keys = new Set()
      for (const [ai, a] of (step?.actions || []).entries()) {
        const aw = `${sw}.actions[${ai}]`
        if (!a?.type) continue // schema reports it
        for (const ref of collectParamRefs(a)) {
          if (!params.has(ref)) errors.push(`${aw}: references "$${ref}" but no param named "${ref}" is declared`)
        }
        const { rate: _rate, ...rest } = a
        for (const ref of collectParamRefs(rest)) {
          if (params.get(ref)?.unit === '%') {
            errors.push(`${aw}: "$${ref}" has unit "%" (substituted as a fraction, 30 -> 0.3) -- use % params only for rate`)
          }
        }
        if (typeof a.rate === 'number' && (a.rate < 0 || a.rate > 1)) errors.push(`${aw}: rate must be between 0 and 1 (got ${a.rate})`)

        // Targets and capabilities.
        let targets = []
        if (AUTO_TARGET_TYPES.has(a.type)) {
          if (a.target) targets = [a.target]
        } else if (!a.target) {
          errors.push(`${aw}: ${a.type} needs a target service`)
        } else if (paramRef(a.target)) {
          const p = params.get(paramRef(a.target))
          if (p && (p.type ?? 'number') !== 'select') errors.push(`${aw}: target "${a.target}" must reference a select param`)
          if (p?.options) targets = p.options
        } else {
          targets = [a.target]
        }
        for (const t of targets) {
          if (!FAULT_CAPABILITIES[t]) errors.push(`${aw}: unknown target service "${t}" (known: ${knownServices.join(', ')})`)
          else if (!FAULT_CAPABILITIES[t].includes(a.type)) errors.push(`${aw}: "${t}" does not support ${a.type} (it supports ${FAULT_CAPABILITIES[t].join(', ')})`)
        }

        if (a.type === 'business_exception') {
          const names = a.params?.exceptions
          if (names !== '*') {
            const list = Array.isArray(names) ? names : (names ? [names] : [])
            if (!list.length) errors.push(`${aw}: business_exception needs params.exceptions (a list of exception names, or "*")`)
            for (const n of list) {
              if (!paramRef(n) && !exceptionNames.has(n)) errors.push(`${aw}: unknown business exception "${n}" -- declare it as \`exception: ${n}\` on a transition`)
            }
          }
        }
        if (a.type === 'iot_anomaly' && !a.params?.device_type) errors.push(`${aw}: iot_anomaly needs params.device_type`)

        const key = `${a.target ?? ''}|${a.type}|${stableKey(a.match)}|${a.type === 'business_exception' ? stableKey(a.params?.exceptions) : ''}`
        if (keys.has(key)) errors.push(`${aw}: duplicates another action in the same step (same target, type and match)`)
        keys.add(key)
      }
    }

    for (const [ei, ev] of (def.dtEvents || []).entries()) {
      const ew = `${where}.dtEvents[${ei}]`
      for (const ref of collectParamRefs(ev)) {
        if (!params.has(ref)) errors.push(`${ew}: references "$${ref}" but no param named "${ref}" is declared`)
      }
      if (ev?.target && !paramRef(ev.target) && !FAULT_CAPABILITIES[ev.target]) errors.push(`${ew}: unknown target service "${ev.target}"`)
    }
  }
  return errors
}

function checkIot (iot) {
  const errors = []
  if (!iot || typeof iot !== 'object') return errors
  for (const [i, dt] of (iot.deviceTypes || []).entries()) {
    if (dt.type && dt.metrics) {
      for (const [j, m] of dt.metrics.entries()) {
        if (typeof m.min === 'number' && typeof m.max === 'number' && m.min >= m.max) errors.push(`iot.deviceTypes[${i}].metrics[${j}] min >= max`);
      }
    }
  }
  return errors
}

// dynatrace.serviceNames keys become Dynatrace service-naming rules matched on
// k8s.deployment.name (provision-dynatrace-business-config.py), so a valid key
// is any backend Deployment the chart can render. Keep in sync with
// `helm template` (all optional services enabled) -> kind: Deployment names.
const VALID_SERVICE_NAME_KEYS = new Set([
  'api-gateway', 'customer-entity-service', 'ops-entity-service', 'identity-service',
  'workflow-service', 'routing-service', 'movement-service', 'notification-service',
  'journey-service', 'transaction-service', 'analytics-service', 'ai-service',
  'demo-control-api', 'iot-simulator', 'news-ticker-service', 'weather-service', 'traffic-bot',
])
// The provisioner's hand-written legacy FLOW_SPECS were removed entirely; every
// flow is now derived from an industry.entities type with states/initial.
const VALID_FLOW_IDS = new Set()

function checkRouting (cfg) {
  const errors = []
  if (cfg.terminology?.routing) errors.push('terminology.routing is not a valid key');
  const categories = cfg.terminology?.requestCategories ?? []
  if (!Array.isArray(categories)) {
    errors.push('terminology.requestCategories must be an array of category-key strings (labels belong in `routing`, keyed by the same category strings)')
    return errors
  }
  // An empty map means "use the services' built-in routing defaults" (the
  // chart's own industry block ships `routing: {}`), same as no map at all.
  if (!cfg.routing || Object.keys(cfg.routing).length === 0) return errors
  const routingKeys = new Set(Object.keys(cfg.routing))
  for (const cat of categories) { if (!routingKeys.has(cat)) errors.push(`missing routing key for ${cat}`) }
  return errors
}

function checkDynatrace (cfg) {
  const errors = []
  const dt = cfg.dynatrace
  if (!dt) return errors
  for (const key of Object.keys(dt.serviceNames ?? {})) { if (!VALID_SERVICE_NAME_KEYS.has(key)) errors.push(`invalid service name ${key} (keys are deployment names: ${[...VALID_SERVICE_NAME_KEYS].join(', ')})`) }
  const derivableEntityFlowIds = new Set(Object.entries(cfg.entities ?? {}).filter(([, def]) => def?.states && def?.initial).map(([id]) => id))
  for (const [i, flow] of (dt.flows ?? []).entries()) {
    const flowId = typeof flow === 'string' ? flow : flow?.id;
    if (!flowId) { errors.push(`dynatrace.flows[${i}] must have id`); continue; }
    if (typeof flow === 'object' && !flow.correlationID) errors.push(`dynatrace.flows[${i}].id "${flowId}" missing correlationID`);
    if (!VALID_FLOW_IDS.has(flowId) && !derivableEntityFlowIds.has(flowId)) errors.push(`invalid flow id ${flowId}`);
  }
  return errors
}

function checkJourneyService (parsed, cfg, isValuesOverlay) {
  const errors = []
  const journeyDef = cfg.entities?.journey
  const allPlacements = [...(cfg.screens?.public ?? []), ...(cfg.screens?.ops ?? []), ...(cfg.home?.public ?? []), ...(cfg.home?.ops ?? [])]
  const usesJourneyEntityType = allPlacements.some(item => typeof item === 'object' && item?.entityType === 'journey')
  if (!journeyDef && !usesJourneyEntityType) return errors
  for (const stateKey of Object.keys(journeyDef?.states ?? {})) { if (!['initiated', 'in_progress', 'completed'].includes(stateKey)) errors.push(`invalid journey state ${stateKey}`) }
  return errors
}

function checkScreens (cfg) { return []; }
function checkRuntimeOwnership (parsed, cfg) { return []; }

// A bare {x, "y"} object (no enclosing array) fails Jackson deserialization on
// the backend and crashes the service on startup. Keep this check so a stale
// cached prompt copy can't reintroduce it silently.
const ROUTE_TOKENS = new Set(['route', 'reverse', 'start', 'end'])

function checkWaypoints (entities) {
  const errors = []
  for (const [entityId, def] of Object.entries(entities || {})) {
    if (!def) continue
    const pos = def.computed?.position
    const waypoints = pos?.waypoints
    if (!waypoints || typeof waypoints !== 'object') continue
    const where = `entities.${entityId}.computed.position`
    const routes = pos.routes && typeof pos.routes === 'object' ? pos.routes : null
    for (const [state, val] of Object.entries(waypoints)) {
      if (typeof val === 'string') {
        if (!ROUTE_TOKENS.has(val)) errors.push(`${where}.waypoints.${state}: "${val}" is not a route token (${[...ROUTE_TOKENS].join(', ')})`)
        else if (!routes || !pos.pathField) errors.push(`${where}.waypoints.${state}: route token "${val}" needs both ${where}.routes and ${where}.pathField`)
        continue
      }
      if (!Array.isArray(val)) errors.push(`${where}.waypoints.${state} must be an array of points (e.g. [{x: 1, "y": 2}]) or a route token, not a bare object`)
    }
    if (routes) {
      if (!pos.pathField) errors.push(`${where}.routes needs ${where}.pathField (the field whose value picks the route)`)
      else if (!def.fields?.[pos.pathField]) errors.push(`${where}.pathField "${pos.pathField}" is not a field of ${entityId}`)
      for (const [key, r] of Object.entries(routes)) {
        if (!Array.isArray(r?.waypoints) || r.waypoints.length < 2) errors.push(`${where}.routes.${key}.waypoints needs at least 2 points`)
      }
      // Every value the field can take must name a route, or those instances never move.
      const possible = [def.fields?.[pos.pathField]?.values, def.generator?.fields?.[pos.pathField]?.values]
        .filter(Array.isArray).flat()
      for (const v of new Set(possible)) {
        if (!routes[v]) errors.push(`${entityId}.${pos.pathField} value "${v}" has no matching ${where}.routes entry`)
      }
    }
  }
  return errors
}

// Fields set by some transition's spawnLinked/set effect don't need a
// generator.fields hint -- collect which (entityType, fieldName) pairs are
// covered that way before flagging "will always be null".
function collectEffectSetFields (entities) {
  const result = {}
  for (const def of Object.values(entities || {})) {
    if (!def) continue
    for (const t of def.transitions || []) {
      for (const eff of t.effects || []) {
        if (eff?.action === 'spawnLinked' && eff.entityType && eff.fields && typeof eff.fields === 'object') {
          result[eff.entityType] = result[eff.entityType] || new Set()
          for (const f of Object.keys(eff.fields)) result[eff.entityType].add(f)
        }
      }
    }
  }
  return result
}

// Required fields with no default, no generator hint and no effect setter are
// null on every generated record. Scoped to `required: true` to avoid flagging
// fields intentionally left to be filled in later via the API.
function checkGeneratedFieldCoverage (entities) {
  const errors = []
  if (!entities || typeof entities !== 'object') return errors
  const effectSetFields = collectEffectSetFields(entities)
  for (const [entityId, def] of Object.entries(entities)) {
    if (!def || typeof def !== 'object') continue
    const genFields = def.generator?.fields || {}
    const externallySet = effectSetFields[entityId] || new Set()
    for (const [fieldName, fieldDef] of Object.entries(def.fields || {})) {
      if (!fieldDef?.required) continue
      if (fieldDef.type === 'ref' || fieldDef.type === 'password') continue
      if (fieldDef.default !== undefined) continue
      if (Object.prototype.hasOwnProperty.call(genFields, fieldName)) continue
      if (externallySet.has(fieldName)) continue
      errors.push(`entities.${entityId}.fields.${fieldName} is required but has no default, no generator.fields.${fieldName} hint, and no effect sets it -- it will be null on every generated record`)
    }
  }
  return errors
}

// A plain string that equals its own key is always a forgotten `{ from: ... }`.
function checkEffectFieldRefs (entities) {
  const errors = []
  for (const [entityId, def] of Object.entries(entities || {})) {
    if (!def) continue
    for (const [ti, t] of (def.transitions || []).entries()) {
      for (const [ei, eff] of (t.effects || []).entries()) {
        if (eff?.action !== 'spawnLinked' || !eff.fields || typeof eff.fields !== 'object') continue
        for (const [key, val] of Object.entries(eff.fields)) {
          if (typeof val === 'string' && val === key) {
            errors.push(`entities.${entityId}.transitions[${ti}].effects[${ei}].fields.${key} is the literal string "${key}" -- if you meant to copy entities.${entityId}'s own "${key}" field, use { from: "${key}" } instead (a plain string is always a literal, never a field reference)`)
          }
        }
      }
    }
  }
  return errors
}

// Helm deep-merges maps key-by-key, so redefining service_request in an overlay
// silently inherits the base city entity's fields/states/generator.
function checkBaseEntityRedefinition (cfg) {
  const errors = []
  if (cfg.entities && Object.prototype.hasOwnProperty.call(cfg.entities, 'service_request') && cfg.entities.service_request !== null) {
    errors.push('entities.service_request is redefined (non-null) -- this merges with the base city entity instead of replacing it (Helm deep-merges maps; only `null` deletes a key). Give your entity a new key and set `service_request: null` instead.')
  }
  return errors
}

/**
 * Validate a full industry config (the CLI's default mode).
 * @param {string} rawText YAML source of a values-<industry>.yaml overlay or a
 *   bare config document.
 * @param {{helmMerge?: boolean}} [opts] `helmMerge` (default true): the file
 *   will be deep-merged over the chart's built-in block by Helm, so the
 *   base-entity redefinition check applies. The Demo Config Manager stores an
 *   upload as-is — nothing is merged — so it passes `helmMerge: false`. That is
 *   also what lets the Helm bootstrap (FR-2.8) load the chart's own built-in
 *   block, which by definition "redefines" the base.
 * @returns {{errors: string[], parsed: any, cfg: any, isValuesOverlay: boolean, notAConfig: boolean}}
 *   `notAConfig` is true when the document has neither an `industry:` block nor
 *   company/theme/screens keys (the CLI silently skips such files).
 */
function validateIndustryConfig (rawText, { helmMerge = true } = {}) {
  const out = { errors: [], parsed: null, cfg: null, isValuesOverlay: false, notAConfig: false }

  const yamlKeyErrors = checkYamlBooleanKeys(rawText)
  if (yamlKeyErrors.length) { out.errors.push(...yamlKeyErrors); return out }

  let parsed
  try {
    parsed = yaml.load(rawText)
  } catch (e) {
    out.errors.push(`YAML parse error: ${e.message}`)
    return out
  }
  out.parsed = parsed

  let cfg = null
  let isValuesOverlay = false
  if (parsed && typeof parsed === 'object' && 'industry' in parsed) { cfg = parsed.industry; isValuesOverlay = true }
  else if (parsed && typeof parsed === 'object' && ('company' in parsed || 'theme' in parsed || 'screens' in parsed)) { cfg = parsed }
  else { out.notAConfig = true; return out }
  out.cfg = cfg
  out.isValuesOverlay = isValuesOverlay

  const schemaErrors = []
  if (!validateSchema(cfg)) {
    for (const e of validateSchema.errors ?? []) {
      schemaErrors.push(`${e.instancePath || '(root)'} ${e.message}${e.params ? ' ' + JSON.stringify(e.params) : ''}`)
    }
  }

  out.errors = [
    ...schemaErrors,
    ...checkEntities(cfg.entities),
    ...checkExceptionNameUniqueness(cfg.entities),
    ...checkFailures(cfg),
    ...checkIot(cfg.iot),
    ...checkRouting(cfg),
    ...checkDynatrace(cfg),
    ...(helmMerge ? checkBaseEntityRedefinition(cfg) : []),
    ...checkWaypoints(cfg.entities),
    ...checkGeneratedFieldCoverage(cfg.entities),
    ...checkEffectFieldRefs(cfg.entities),
    ...checkScreens(cfg),
    ...checkJourneyService(parsed, cfg, isValuesOverlay),
    ...checkRuntimeOwnership(parsed, cfg),
  ]
  return out
}

/**
 * Validate just the entity/exception/failure rules (the CLI's
 * --entities-only mode, used for the base chart values file, which is a full
 * chart values file rather than an authorable overlay).
 * @returns {{errors: string[], cfg: any, notAConfig: boolean}}
 */
function validateEntitiesOnly (rawText) {
  const out = { errors: [], cfg: null, notAConfig: false }

  const yamlKeyErrors = checkYamlBooleanKeys(rawText)
  if (yamlKeyErrors.length) { out.errors.push(...yamlKeyErrors); return out }

  let parsed
  try {
    parsed = yaml.load(rawText)
  } catch (e) {
    out.errors.push(`YAML parse error: ${e.message}`)
    return out
  }

  let cfg = null
  if (parsed && typeof parsed === 'object' && 'industry' in parsed) cfg = parsed.industry
  else if (parsed && typeof parsed === 'object' && ('company' in parsed || 'theme' in parsed || 'screens' in parsed)) cfg = parsed
  else { out.notAConfig = true; return out }
  out.cfg = cfg

  out.errors = [
    ...checkEntities(cfg.entities),
    ...checkExceptionNameUniqueness(cfg.entities),
    ...checkFailures(cfg),
  ]
  return out
}

module.exports = { validateIndustryConfig, validateEntitiesOnly }
