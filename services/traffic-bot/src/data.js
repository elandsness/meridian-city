'use strict'

const config = require('./config')

const INDUSTRY_CONFIG = config.INDUSTRY_CONFIG || {}
const INDUSTRY_ID = INDUSTRY_CONFIG.id || 'generic'
const PATH_MAP = { buildings: '/api/v1/city/buildings', assets: '/api/v1/assets', incidents: '/api/v1/incidents' }
const getPath = (key) => PATH_MAP[key] || '/api/v1/unknown'

// Demo-data pools (zones, requestTemplates, chatQuestions, firstNames, ...) come
// from the overlay's `industry.data`, which reaches the bot inside INDUSTRY_CONFIG
// (helm/templates/traffic-bot.yaml). An INDUSTRY_DATA env var, if set, still
// overrides individual keys. Anything missing falls back to the city defaults below.
let ENV_DATA = {}
try {
  if (process.env.INDUSTRY_DATA) ENV_DATA = JSON.parse(process.env.INDUSTRY_DATA)
} catch (err) {
  console.warn('[traffic-bot] INDUSTRY_DATA is not valid JSON:', err.message)
}
const OVERRIDE = { ...(INDUSTRY_CONFIG.data || {}), ...ENV_DATA }

const pick = (key, fallback) => Array.isArray(OVERRIDE[key]) && OVERRIDE[key].length ? OVERRIDE[key] : fallback
const FIRST_NAMES = pick('firstNames', ['Alice', 'Bob', 'Carol', 'David', 'Emma', 'Frank', 'Grace', 'Henry','Iris', 'Jack', 'Karen', 'Leo', 'Maya', 'Noah', 'Olivia', 'Paul','Quinn', 'Rachel', 'Sam', 'Tara', 'Uma', 'Victor', 'Wendy', 'Xander','Yasmin', 'Zoe', 'Aaron', 'Brianna', 'Carlos', 'Diana'])
const LAST_NAMES = pick('lastNames', ['Smith', 'Johnson', 'Williams', 'Brown', 'Jones', 'Garcia', 'Miller','Davis', 'Rodriguez', 'Martinez', 'Hernandez', 'Lopez', 'Gonzalez','Wilson', 'Anderson', 'Thomas', 'Taylor', 'Moore', 'Jackson', 'Martin','Lee', 'Perez', 'Thompson', 'White', 'Harris'])
const EMAIL_DOMAINS = pick('emailDomains', ['gmail.com', 'yahoo.com', 'outlook.com', 'meridianmail.com', 'generic-mail.org'])
const ZONES = pick('zones', ['zone-north', 'zone-south', 'zone-east', 'zone-west', 'zone-central'])
const REQUEST_TEMPLATES = pick('requestTemplates', [
  { category: 'infrastructure', title: 'Pothole on Main St',        description: 'Large pothole near the intersection of Main St and Oak Ave causing vehicle damage.' },
  { category: 'infrastructure', title: 'Broken sidewalk',           description: 'Cracked and raised sidewalk panel creating a trip hazard on Elm Street.' },
  { category: 'infrastructure', title: 'Graffiti on bridge',        description: 'Graffiti has appeared on the underpass wall in the city.' },
  { category: 'infrastructure', title: 'Damaged guardrail',         description: 'Guardrail on River Road bridge is bent and needs urgent repair.' },
  { category: 'environment',    title: 'Illegal dumping',           description: 'Debris and waste illegally dumped in the vacant lot on Maple Drive.' },
  { category: 'environment',    title: 'Fallen tree blocking path', description: 'Large fallen tree is blocking the bike path in Riverside Park.' },
  { category: 'environment',    title: 'Overgrown vegetation',      description: 'Vegetation is encroaching on Heritage Lane, reducing visibility at the bend.' },
  { category: 'environment',    title: 'Dead animal on road',       description: 'Dead animal on the roadway on Pine Avenue needs to be removed.' },
  { category: 'safety',         title: 'Broken street light',       description: 'Street light on Cedar Boulevard has been out for over a week.' },
  { category: 'safety',         title: 'Vandalism at bus stop',     description: 'Bus stop shelter at 5th and Broadway has been vandalized, glass broken.' },
  { category: 'safety',         title: 'Abandoned vehicle',         description: 'Vehicle with no plates has been parked on Birch Street for two weeks.' },
  { category: 'utilities',      title: 'Water leak',                description: 'Water leaking from pipe at Park Ave and 3rd Street, pavement damage visible.' },
  { category: 'utilities',      title: 'No water pressure',         description: 'Residents on Willow Lane have experienced low water pressure for three days.' },
  { category: 'utilities',      title: 'Street drain blocked',      description: 'Drain on the corner of Ash Road is blocked causing flooding during rain.' },
  { category: 'transport',      title: 'Malfunctioning traffic light', description: 'Traffic lights at Oak St and Pine Ave are cycling incorrectly, causing congestion.' },
  { category: 'transport',      title: 'Missing road sign',         description: 'Stop sign at Birch Rd and Highway 9 has been knocked down.' },
  { category: 'transport',      title: 'Bike lane and obstruction',     description: 'Construction debris is blocking the bike lane on 2nd Avenue.' },
])
const PRIORITIES = ['low', 'normal', 'normal', 'normal', 'high', 'urgent']
const CHAT_QUESTIONS = pick('chatQuestions', ['Where do I report a broken streetlight?','How do I submit a service request for a pothole?','What are the current active incidents in the system?','How long does it take to resolve a service request?','Is there a water outage in the north zone?','How do I check the status of my service request?','What categories of service requests can I submit?','Are there any road closures today?','How do I contact the operator services and utilities department?','What should I do if I see a downed power line?','Is the recycling center open this weekend?','How do I report illegal dumping in my neighborhood?','Can I track my service request online?','Who do I contact about a noisy neighbor?','Is the park on Oak Avenue open during winter?','How do I apply for a street permit?','What happens after I submit a service request?','Can I attach photos to a service request?','Is there a water main break on Elm Street?','How do I report graffiti?'])

function randomItem(arr) { return arr[Math.floor(Math.random() * arr.length)] }
function randomInt(min, max) { return Math.floor(Math.random() * (max - min + 1)) + min }
function generateCitizen() {
  const firstName = randomItem(FIRST_NAMES)
  const lastName  = randomItem(LAST_NAMES)
  const num       = randomInt(10, 999)
  return { first_name: firstName, last_name:  lastName, email: `${firstName.toLowerCase()}.${lastName.toLowerCase()}${num}@${randomItem(EMAIL_DOMAINS)}`, zone_id: randomItem(ZONES) }
}
function generateServiceRequest(citizenId) {
  const template = randomItem(REQUEST_TEMPLATES)
  return { citizen_id:  citizenId, category:    template.category, title:       template.title, description: template.description, zone_id:     randomItem(ZONES), priority:    randomItem(PRIORITIES) }
}
function randomChatQuestion() { return randomItem(CHAT_QUESTIONS) }
// ---------------------------------------------------------------------------
// Entity create bodies
// ---------------------------------------------------------------------------

const STREETS = ['Main St', 'Oak Ave', 'Maple Dr', 'Cedar Ln', 'Elm St', 'Park Blvd', 'Washington Ave', 'Lincoln Rd']

/** Picks a random value, preferring one not in `excluded` when that still leaves a choice. */
function pickValue(values, excluded) {
  let candidates = values
  if (excluded && excluded.size) {
    const remaining = values.filter(v => !excluded.has(String(v)))
    if (remaining.length) candidates = remaining
  }
  return String(randomItem(candidates))
}

/**
 * Port of entity-engine's EntityFactory.generateFieldValue: the value its
 * generator would produce from `generator.fields[fieldName]`, or null when the
 * hint gives it nothing to go on. Keep the two in step.
 */
function valueFromHint(fieldDef, hint, usedValues) {
  if (hint == null) return null
  const type = fieldDef.type

  if (Array.isArray(hint)) {
    if (!hint.length) return null
    const picked = randomItem(hint)
    if (picked && typeof picked === 'object') {
      if (Array.isArray(picked.values) && picked.values.length) {
        return pickValue(picked.values, fieldDef.unique ? usedValues : null)
      }
      return null
    }
    return String(picked)
  }

  if (typeof hint === 'object') {
    if (type === 'boolean') {
      const p = typeof hint.probability === 'number' ? hint.probability : 0.5
      return Math.random() < p
    }
    if (type === 'enum' && Array.isArray(fieldDef.values) && fieldDef.values.length) {
      return pickValue(fieldDef.values, fieldDef.unique ? usedValues : null)
    }
    if (type === 'number' && typeof hint.min === 'number' && typeof hint.max === 'number') {
      return Math.round(hint.min + Math.random() * (hint.max - hint.min))
    }
    if (type === 'string') {
      const first = randomItem(FIRST_NAMES)
      const last = randomItem(LAST_NAMES)
      if (hint.faker === 'fullName') return `${first} ${last}`
      if (hint.faker === 'firstName') return first
      if (hint.faker === 'lastName') return last
      if (hint.faker === 'streetAddress') return `${randomInt(100, 9999)} ${randomItem(STREETS)}`
      if (Array.isArray(hint.values) && hint.values.length) return pickValue(hint.values, fieldDef.unique ? usedValues : null)
    }
  }
  return null
}

const TEMPLATE_FIELDS = ['title', 'description', 'category']

/**
 * Value for a field with no usable generator hint, drawn from the industry's
 * `data` pools where the field name says what it is. Returns undefined when
 * there's nothing in-domain to send.
 */
function valueFromDataPools(fieldName, fieldDef, ctx) {
  const type = fieldDef.type
  if (type === 'password') return 'p@ssword123'
  if (type === 'boolean') return Math.random() < 0.5
  if (type === 'enum') {
    const values = Array.isArray(fieldDef.values) ? fieldDef.values : []
    if (!values.length) return undefined
    // Keep a templated request's category consistent with its title/description.
    if (fieldName === 'category' && ctx.template && values.includes(ctx.template.category)) return ctx.template.category
    return pickValue(values, fieldDef.unique ? ctx.usedValues[fieldName] : null)
  }
  if (type !== 'string') return undefined

  if (ctx.template && TEMPLATE_FIELDS.includes(fieldName)) return ctx.template[fieldName]
  if (/(^|_)zone(_id)?$/.test(fieldName)) return randomItem(ZONES)
  if (fieldName === 'first_name') return ctx.person.first
  if (fieldName === 'last_name') return ctx.person.last
  if (/(^|_)(full_)?name$/.test(fieldName)) return `${ctx.person.first} ${ctx.person.last}`
  if (/(^|_)email$/.test(fieldName)) {
    return `${ctx.person.first.toLowerCase()}.${ctx.person.last.toLowerCase()}${randomInt(10, 999)}@${randomItem(EMAIL_DOMAINS)}`
  }
  return undefined
}

/** Last resort for a REQUIRED field (entity-engine 400s a client create that omits one). */
function requiredFallback(fieldName, fieldDef) {
  if (fieldDef.type === 'number') return randomInt(10, 1000)
  const label = String(fieldDef.label || fieldName).replace(/_/g, ' ')
  return `${label.charAt(0).toUpperCase()}${label.slice(1)} ${randomInt(100, 999)}`
}

/**
 * Body for a client create (POST /api/v1/entities/{type}).
 *
 * entity-engine's create (EntityFactory.build) fills every field the client
 * omits from its `default` or `generator.fields` hint -- the same path its own
 * simpleSteadyState generator uses, including keeping `unique` fields unique
 * among active instances. So the bot leaves those fields out and lets the engine
 * fill them. The exception is `required` fields: createFromClient rejects a body
 * missing one before generation runs, so the bot generates those itself from the
 * same hint (avoiding `usedValues` for unique ones).
 *
 * Fields with no hint get an in-domain value from `industry.data` (request
 * templates for title/description/category, zones, names) or a random enum
 * value; otherwise they are left out (null) rather than filled with junk.
 * Ref fields are never sent: linkOnCreate binds them.
 *
 * @param {object} definition       entity definition from industry.entities
 * @param {object} [usedValues]     fieldName -> Set of values held by active instances
 */
function generateEntityBody(entityType, definition, usedValues = {}) {
  const fields = definition?.fields || {}
  const hints = definition?.generator?.fields || {}
  const hasTemplateFields = Object.entries(fields)
    .some(([name, def]) => (name === 'title' || name === 'description') && def?.type === 'string')
  const ctx = {
    template: hasTemplateFields ? randomItem(REQUEST_TEMPLATES) : null,
    person: { first: randomItem(FIRST_NAMES), last: randomItem(LAST_NAMES) },
    usedValues,
  }

  const body = {}
  for (const [fieldName, fieldDef] of Object.entries(fields)) {
    if (!fieldDef || fieldDef.type === 'ref') continue
    const required = Boolean(fieldDef.required)
    const hint = hints[fieldName]

    if (fieldDef.default !== undefined) {
      if (required) body[fieldName] = fieldDef.default
      continue
    }

    // A hint the engine can turn into a value (probed with the same logic).
    let value = valueFromHint(fieldDef, hint, usedValues[fieldName])
    if (value != null && !required) continue // entity-engine generates it on create
    if (value == null) value = valueFromDataPools(fieldName, fieldDef, ctx)
    if (value == null && required) value = requiredFallback(fieldName, fieldDef)
    if (value != null) body[fieldName] = value
  }
  return body
}

module.exports = { generateCitizen, generateServiceRequest, randomChatQuestion, ZONES, CHAT_QUESTIONS, REQUEST_TEMPLATES, getPath, INDUSTRY_ID, generateEntityBody }
