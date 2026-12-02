'use strict'

/**
 * Operator-tunable failure params and `$param` substitution.
 *
 * Declared per failure:
 *   { name, label, type: number|select, min, max, step, default, unit, options | optionsFrom }
 *
 * Substitution rules (deliberately tiny so an LLM can author them):
 *   - any action field whose value is exactly the string "$<param>" is replaced by that param's value
 *   - params with unit "%" are substituted as a FRACTION (value / 100)
 *   - nothing else is evaluated
 */

const { FailureError } = require('./errors')

const PARAM_REF = /^\$([A-Za-z_][A-Za-z0-9_]*)$/

function paramRef (value) {
  if (typeof value !== 'string') return null
  const m = PARAM_REF.exec(value)
  return m ? m[1] : null
}

/**
 * Validate operator input against the declarations; fill defaults.
 * @param {object[]} decls  resolved param declarations (select options already concrete)
 * @param {object} input    operator values (natural units, e.g. 30 for 30%)
 * @returns {Record<string, number|string>}
 */
function resolveParams (decls = [], input = {}) {
  const values = {}
  const errors = []
  for (const d of decls) {
    const raw = input[d.name] !== undefined && input[d.name] !== null && input[d.name] !== '' ? input[d.name] : d.default
    if ((d.type ?? 'number') === 'select') {
      const options = (d.options ?? []).map(String)
      if (raw === undefined) { errors.push(`${d.name} is required`); continue }
      if (options.length && !options.includes(String(raw))) {
        errors.push(`${d.name} must be one of ${options.join(', ')}`)
        continue
      }
      values[d.name] = String(raw)
    } else {
      const n = Number(raw)
      if (raw === undefined || !Number.isFinite(n)) { errors.push(`${d.name} must be a number`); continue }
      if (typeof d.min === 'number' && n < d.min) { errors.push(`${d.name} must be >= ${d.min}`); continue }
      if (typeof d.max === 'number' && n > d.max) { errors.push(`${d.name} must be <= ${d.max}`); continue }
      values[d.name] = n
    }
  }
  if (errors.length) throw new FailureError(422, 'Invalid failure params', { errors })
  return values
}

/**
 * Replace "$param" strings anywhere inside `value` (objects/arrays walked recursively).
 * @param {*} value
 * @param {Record<string, *>} values  output of resolveParams
 * @param {object[]} decls
 */
function substitute (value, values, decls = []) {
  const name = paramRef(value)
  if (name) {
    if (!(name in values)) throw new FailureError(422, `Unknown param reference "$${name}"`)
    const decl = decls.find((d) => d.name === name)
    return decl?.unit === '%' ? Number(values[name]) / 100 : values[name]
  }
  if (Array.isArray(value)) return value.map((v) => substitute(v, values, decls))
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, substitute(v, values, decls)]))
  }
  return value
}

module.exports = { resolveParams, substitute, paramRef }
