import { fireEvent, render, screen } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import IndustryNotice from '../IndustryNotice.jsx'
import { bootstrapIndustry, dismissNotice, getIndustryState, resetIndustryStore } from '../../config/industry.js'

function stubFetch(routes) {
  global.fetch = vi.fn(async (url) => {
    if (Object.prototype.hasOwnProperty.call(routes, url)) {
      return { ok: true, status: 200, json: async () => routes[url] }
    }
    return { ok: false, status: 404, json: async () => ({}) }
  })
}

beforeEach(() => {
  resetIndustryStore()
  window.history.replaceState(null, '', '/')
})

describe('IndustryNotice (FR-7.2)', () => {
  it('renders nothing while no fallback happened', () => {
    render(<IndustryNotice />)
    expect(screen.queryByRole('status')).toBeNull()
  })

  it('names the missing and showing industries, and is dismissible', async () => {
    window.history.replaceState(null, '', '/?industry=ghost')
    stubFetch({
      '/api/v1/industries': { items: [{ industry_id: 'city', is_default: true }], config_version: 7 },
    })
    await bootstrapIndustry()
    expect(getIndustryState().notice).toEqual({ missing: 'ghost', showing: 'city' })

    render(<IndustryNotice />)
    expect(screen.getByRole('status').textContent).toContain("ghost isn't loaded; showing city")

    fireEvent.click(screen.getByLabelText('Dismiss notice'))
    expect(screen.queryByRole('status')).toBeNull()
    expect(getIndustryState().notice).toBeNull()
  })

  it('stays hidden for a plain default load (no QSP)', async () => {
    stubFetch({ '/api/v1/industries': { items: [{ industry_id: 'city', is_default: true }], config_version: 7 } })
    await bootstrapIndustry()
    render(<IndustryNotice />)
    expect(screen.queryByRole('status')).toBeNull()
  })

  it('surfaces an error banner when the active industry config fetch fails (F2)', async () => {
    window.history.replaceState(null, '', '/?industry=airport')
    stubFetch({
      '/api/v1/industries': { items: [{ industry_id: 'airport', is_default: true }], config_version: 7 },
      // airport config route intentionally absent -> stubFetch 404s it
    })
    await bootstrapIndustry()
    expect(getIndustryState().configError).toBeTruthy()
    render(<IndustryNotice />)
    expect(screen.getByRole('alert').textContent).toContain('airport')
  })
})
