import { beforeEach, describe, expect, it, vi } from 'vitest'
import { QueryClient } from '@tanstack/react-query'
import DEFAULT_CONFIG from '../defaults.js'
import {
  bootstrapIndustry,
  dismissNotice,
  getActiveIndustryId,
  getIndustryState,
  handleUnknownIndustry400,
  readQspIndustry,
  resetIndustryStore,
  switchIndustry,
} from '../industry.js'

const PICKER = {
  items: [
    { industry_id: 'city', is_default: true },
    { industry_id: 'airport' },
  ],
  config_version: 7,
}

// Exact-match router for the global fetch stub: url -> response body.
function stubFetch(routes) {
  global.fetch = vi.fn(async (url) => {
    if (Object.prototype.hasOwnProperty.call(routes, url)) {
      const body = routes[url]
      return { ok: true, status: 200, json: async () => body }
    }
    return { ok: false, status: 404, json: async () => ({ error: 'not found' }) }
  })
}

beforeEach(() => {
  resetIndustryStore()
  window.history.replaceState(null, '', '/')
})

describe('readQspIndustry', () => {
  it('parses, trims and rejects blank ids', () => {
    expect(readQspIndustry('?industry=airport')).toBe('airport')
    expect(readQspIndustry('?industry=%20airport%20')).toBe('airport')
    expect(readQspIndustry('?industry=&other=1')).toBeNull()
    expect(readQspIndustry('?other=1')).toBeNull()
    expect(readQspIndustry('')).toBeNull()
  })
})

describe('bootstrapIndustry', () => {
  it('uses the QSP industry when loaded, and caches config under (industry_id, config_version)', async () => {
    window.history.replaceState(null, '', '/?industry=airport')
    stubFetch({
      '/api/v1/industries': PICKER,
      '/api/v1/industries/airport/config': { company: { name: 'SkyPort' } },
    })
    const qc = new QueryClient()
    await bootstrapIndustry({ queryClient: qc })

    expect(getActiveIndustryId()).toBe('airport')
    expect(getIndustryState().config.company.name).toBe('SkyPort')
    // FR-7.1: the react-query key is (industry_id, config_version).
    expect(qc.getQueryData(['industry-config', 'airport', 7])).toBeTruthy()
  })

  it('falls back to the default industry with a notice when the QSP names an unknown id', async () => {
    window.history.replaceState(null, '', '/?industry=ghost')
    stubFetch({ '/api/v1/industries': PICKER })
    await bootstrapIndustry()

    expect(getActiveIndustryId()).toBe('city')
    expect(getIndustryState().notice).toEqual({ missing: 'ghost', showing: 'city' })
  })

  it('loads the default industry silently when there is no QSP', async () => {
    stubFetch({ '/api/v1/industries': PICKER })
    await bootstrapIndustry()

    expect(getActiveIndustryId()).toBe('city')
    expect(getIndustryState().notice).toBeNull()
  })

  it('picks the first loaded industry when none is flagged default', async () => {
    stubFetch({
      '/api/v1/industries': { items: [{ industry_id: 'airport' }, { industry_id: 'city' }], config_version: 1 },
    })
    await bootstrapIndustry()
    expect(getActiveIndustryId()).toBe('airport')
  })

  it('renders baked defaults with no notice when the gateway is unreachable', async () => {
    window.history.replaceState(null, '', '/?industry=airport')
    global.fetch = vi.fn(() => Promise.reject(new Error('network down')))
    await bootstrapIndustry()

    expect(getActiveIndustryId()).toBeNull()
    expect(getIndustryState().config).toBe(DEFAULT_CONFIG)
    expect(getIndustryState().notice).toBeNull()
  })

  it('reports the merged config through onConfig', async () => {
    stubFetch({ '/api/v1/industries': PICKER })
    const onConfig = vi.fn()
    await bootstrapIndustry({ onConfig })
    expect(onConfig).toHaveBeenCalledTimes(1)
    expect(onConfig.mock.calls[0][0].company.name).toBeTruthy()
  })
})

describe('handleUnknownIndustry400 (FR-7.2 runtime fallback)', () => {
  it('switches to the default industry and raises the notice', async () => {
    window.history.replaceState(null, '', '/?industry=city')
    stubFetch({ '/api/v1/industries': PICKER })
    await bootstrapIndustry()
    expect(getActiveIndustryId()).toBe('city')

    // city was removed while the tab was open; the next API call 400s.
    stubFetch({ '/api/v1/industries': { items: [{ industry_id: 'airport', is_default: true }], config_version: 9 } })
    await handleUnknownIndustry400()

    expect(getActiveIndustryId()).toBe('airport')
    expect(getIndustryState().notice).toEqual({ missing: 'city', showing: 'airport' })
    expect(getIndustryState().configVersion).toBe(9)
  })

  it('collapses concurrent 400s into a single picker fetch', async () => {
    stubFetch({ '/api/v1/industries': PICKER })
    await bootstrapIndustry()
    const fetchSpy = global.fetch
    fetchSpy.mockClear() // drop the bootstrap fetch; count only fallback ones
    await Promise.all([handleUnknownIndustry400(), handleUnknownIndustry400(), handleUnknownIndustry400()])
    const pickerCalls = fetchSpy.mock.calls.filter(([url]) => url === '/api/v1/industries')
    expect(pickerCalls).toHaveLength(1)
  })

  it('clears the industry only when nothing is loaded (no notice, no crash)', async () => {
    stubFetch({ '/api/v1/industries': { items: [], config_version: 0 } })
    await handleUnknownIndustry400()
    expect(getActiveIndustryId()).toBeNull()
    expect(getIndustryState().notice).toBeNull()
  })
})

describe('switchIndustry / dismissNotice', () => {
  it('switchIndustry re-skins and refetches the config for the new industry', async () => {
    stubFetch({
      '/api/v1/industries': PICKER,
      '/api/v1/industries/airport/config': { company: { name: 'SkyPort' } },
    })
    const qc = new QueryClient()
    await bootstrapIndustry({ queryClient: qc })
    expect(getIndustryState().config.company.name).not.toBe('SkyPort')

    await switchIndustry('airport')
    expect(getActiveIndustryId()).toBe('airport')
    expect(getIndustryState().config.company.name).toBe('SkyPort')
    expect(getIndustryState().notice).toBeNull()
  })

  it('switchIndustry is a no-op for the active or empty id', async () => {
    stubFetch({ '/api/v1/industries': PICKER })
    await bootstrapIndustry()
    const calls = global.fetch.mock.calls.length
    await switchIndustry('city')
    await switchIndustry(null)
    expect(global.fetch.mock.calls).toHaveLength(calls)
  })

  it('dismissNotice clears the fallback notice', async () => {
    window.history.replaceState(null, '', '/?industry=ghost')
    stubFetch({ '/api/v1/industries': PICKER })
    await bootstrapIndustry()
    expect(getIndustryState().notice).toBeTruthy()
    dismissNotice()
    expect(getIndustryState().notice).toBeNull()
  })
})

describe('F2 review fixes', () => {
  it('switchIndustry ignores a slower earlier response so the newest skin wins', async () => {
    const delay = (ms) => new Promise((r) => setTimeout(r, ms))
    global.fetch = vi.fn(async (url) => {
      if (url === '/api/v1/industries') return { ok: true, status: 200, json: async () => PICKER }
      if (url === '/api/v1/industries/airport/config') {
        await delay(25) // slower earlier response
        return { ok: true, status: 200, json: async () => ({ company: { name: 'SkyPort' } }) }
      }
      if (url === '/api/v1/industries/banking/config') {
        return { ok: true, status: 200, json: async () => ({ company: { name: 'BankingCorp' } }) }
      }
      return { ok: false, status: 404, json: async () => ({}) }
    })
    await bootstrapIndustry() // city
    // Fire airport (slow) then banking (fast) without awaiting the first.
    await Promise.all([switchIndustry('airport'), switchIndustry('banking')])
    expect(getActiveIndustryId()).toBe('banking')
    // Without the race guard the slower airport config would land last.
    expect(getIndustryState().config.company.name).toBe('BankingCorp')
  })

  it('surfaces a config-error state when the active industry config fetch fails, clears on success', async () => {
    stubFetch({
      '/api/v1/industries': PICKER,
      '/api/v1/industries/city/config': { company: { name: 'Meridian City' } },
      '/api/v1/industries/banking/config': { company: { name: 'BankingCorp' } },
      // airport config route intentionally absent -> stubFetch 404s it
    })
    await bootstrapIndustry() // city loads cleanly
    expect(getIndustryState().configError).toBeNull()

    await switchIndustry('airport') // config 404s
    expect(getActiveIndustryId()).toBe('airport')
    expect(getIndustryState().configError).toBeTruthy()
    expect(getIndustryState().configError.industryId).toBe('airport')

    await switchIndustry('banking') // success clears the error
    expect(getActiveIndustryId()).toBe('banking')
    expect(getIndustryState().configError).toBeNull()
  })
})
