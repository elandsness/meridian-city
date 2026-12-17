// FR-7.6: the public portal loads its RUM agent at runtime from the fetched
// industry config (config.rum_tag) — nginx no longer injects a static snippet.
import { beforeEach, describe, expect, it } from 'vitest'
import { loadRumTag, resetRumLoader } from '../rum-loader.js'

const TAG = '<script type="text/javascript" src="https://js-cdn.dynatrace.com/jstag/17b/x/y_complete.js" crossorigin="anonymous"></script>'

function headScripts () {
  return Array.from(document.head.querySelectorAll('script[src]'))
}

beforeEach(() => {
  resetRumLoader()
  headScripts().forEach((s) => s.remove())
})

describe('loadRumTag', () => {
  it('injects the agent script from the tag settings', () => {
    expect(loadRumTag(TAG)).toBe(true)
    const scripts = headScripts()
    expect(scripts).toHaveLength(1)
    expect(scripts[0].getAttribute('src')).toBe('https://js-cdn.dynatrace.com/jstag/17b/x/y_complete.js')
    expect(scripts[0].getAttribute('crossorigin')).toBe('anonymous')
  })

  it('injects at most one agent per page load (switching industries never double-initializes)', () => {
    expect(loadRumTag(TAG)).toBe(true)
    expect(loadRumTag(TAG)).toBe(false)
    expect(loadRumTag('<script src="https://js-cdn.dynatrace.com/jstag/other/z_complete.js"></script>')).toBe(false)
    expect(headScripts()).toHaveLength(1)
  })

  it('is a safe no-op for absent or malformed tag settings', () => {
    expect(loadRumTag(undefined)).toBe(false)
    expect(loadRumTag(null)).toBe(false)
    expect(loadRumTag('')).toBe(false)
    expect(loadRumTag('   ')).toBe(false)
    expect(loadRumTag('<div>not a script</div>')).toBe(false)
    expect(loadRumTag('<script>inline only, no src</script>')).toBe(false)
    expect(headScripts()).toHaveLength(0)
  })

  it('resetRumLoader allows a fresh injection (test isolation)', () => {
    expect(loadRumTag(TAG)).toBe(true)
    resetRumLoader()
    expect(headScripts()).toHaveLength(0)
    expect(loadRumTag(TAG)).toBe(true)
    expect(headScripts()).toHaveLength(1)
  })
})