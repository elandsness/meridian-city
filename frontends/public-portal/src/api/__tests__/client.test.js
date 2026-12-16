import { beforeEach, describe, expect, it, vi } from 'vitest'
import client, { loginRedirectUrl } from '../client.js'
import { bootstrapIndustry, getActiveIndustryId, getIndustryState, resetIndustryStore } from '../../config/industry.js'

const PICKER = {
  items: [
    { industry_id: 'city', is_default: true },
    { industry_id: 'airport' },
  ],
  config_version: 7,
}

let captured = []

// jsdom (as wired by this vitest setup) exposes sessionStorage but not
// localStorage -- shim it with an in-memory Map. The app only uses the
// getItem/setItem/removeItem surface.
function memoryStorage() {
  const store = new Map()
  return {
    getItem: (k) => (store.has(String(k)) ? store.get(String(k)) : null),
    setItem: (k, v) => void store.set(String(k), String(v)),
    removeItem: (k) => void store.delete(String(k)),
    clear: () => store.clear(),
  }
}

function stubAdapter(handler) {
  client.defaults.adapter = async (config) => {
    captured.push(config)
    return handler(config)
  }
}

function okResponse(config, data = { items: [] }) {
  return Promise.resolve({ data, status: 200, statusText: 'OK', headers: {}, config, request: {} })
}

function httpError(config, status, data) {
  const err = new Error(`Request failed with status code ${status}`)
  err.response = { data, status, statusText: '', headers: {}, config }
  return Promise.reject(err)
}

function stubFetch(routes) {
  global.fetch = vi.fn(async (url) => {
    if (Object.prototype.hasOwnProperty.call(routes, url)) {
      return { ok: true, status: 200, json: async () => routes[url] }
    }
    return { ok: false, status: 404, json: async () => ({}) }
  })
}

beforeEach(() => {
  vi.stubGlobal('localStorage', memoryStorage())
  resetIndustryStore()
  captured = []
  stubFetch({ '/api/v1/industries': PICKER })
  stubAdapter((config) => okResponse(config))
})

describe('X-Meridian-Industry request header (FR-7.3)', () => {
  it('is attached to every API call once an industry is resolved', async () => {
    await bootstrapIndustry()
    expect(getActiveIndustryId()).toBe('city')

    await client.get('/api/v1/entities')
    expect(captured).toHaveLength(1)
    const headers = captured[0].headers
    expect(headers.get('X-Meridian-Industry')).toBe('city')
    // The QSP itself must never reach a backend as a query param.
    expect(captured[0].url).toBe('/api/v1/entities')
  })

  it('is omitted while no industry is resolved (gateway applies its default)', async () => {
    await client.get('/api/v1/entities')
    expect(captured).toHaveLength(1)
    expect(captured[0].headers.get('X-Meridian-Industry')).toBeFalsy()
  })
})

describe('unknown-industry 400 (FR-7.2)', () => {
  it('triggers the store fallback: switch to default + notice', async () => {
    window.history.replaceState(null, '', '/?industry=city')
    await bootstrapIndustry()
    expect(getActiveIndustryId()).toBe('city')

    // city is removed while the tab is open: every API call now 400s.
    stubFetch({ '/api/v1/industries': { items: [{ industry_id: 'airport', is_default: true }], config_version: 9 } })
    stubAdapter((config) => httpError(config, 400, { error: 'Unknown industry', message: 'nope' }))

    await expect(client.get('/api/v1/entities')).rejects.toThrow()
    // The interceptor fires the fallback asynchronously; let it settle.
    await vi.waitFor(() => expect(getActiveIndustryId()).toBe('airport'))
    expect(getIndustryState().notice).toEqual({ missing: 'city', showing: 'airport' })
  })

  it('does not treat other 400s as an industry fallback', async () => {
    await bootstrapIndustry()
    stubAdapter((config) => httpError(config, 400, { error: 'Bad request' }))
    await expect(client.get('/api/v1/entities')).rejects.toThrow()
    expect(getActiveIndustryId()).toBe('city')
    expect(getIndustryState().notice).toBeNull()
  })
})

describe('401 handling', () => {
  it('clears the stored token and keeps ?industry= on the /login redirect target', async () => {
    localStorage.setItem('meridian_token', 't')
    localStorage.setItem('meridian_user', '{}')
    window.history.replaceState(null, '', '/?industry=airport')
    stubFetch({
      '/api/v1/industries': { items: [{ industry_id: 'airport', is_default: true }], config_version: 3 },
    })
    await bootstrapIndustry()
    stubAdapter((config) => httpError(config, 401, { error: 'unauthorized' }))

    await expect(client.get('/api/v1/entities')).rejects.toThrow()
    expect(localStorage.getItem('meridian_token')).toBeNull()
    expect(localStorage.getItem('meridian_user')).toBeNull()
    // jsdom logs "Not implemented: navigation" for the href assignment; the
    // redirect target itself is the pure helper's job.
    expect(loginRedirectUrl()).toBe('/login?industry=airport')
  })
})
