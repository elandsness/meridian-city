import { fireEvent, render, screen } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { BrowserRouter, Link, Route, Routes } from 'react-router-dom'
import QspSync from '../QspSync.jsx'
import { bootstrapIndustry, resetIndustryStore } from '../../config/industry.js'

const PICKER = {
  items: [
    { industry_id: 'city', is_default: true },
    { industry_id: 'airport' },
  ],
  config_version: 7,
}

function stubFetch(routes) {
  global.fetch = vi.fn(async (url) => {
    if (Object.prototype.hasOwnProperty.call(routes, url)) {
      return { ok: true, status: 200, json: async () => routes[url] }
    }
    return { ok: false, status: 404, json: async () => ({}) }
  })
}

// BrowserRouter (like production): QspSync's replace navigations land on the
// real jsdom window.location, which is what the assertions below check.
function Harness() {
  return (
    <BrowserRouter>
      <QspSync />
      <Routes>
        <Route path="/" element={<Link to="/store">to store</Link>} />
        <Route path="/store" element={<div>store page</div>} />
      </Routes>
    </BrowserRouter>
  )
}

beforeEach(() => {
  resetIndustryStore()
  window.history.replaceState(null, '', '/')
})

describe('QspSync (FR-7.4)', () => {
  it('puts the active industry into the URL on mount', async () => {
    stubFetch({ '/api/v1/industries': PICKER })
    await bootstrapIndustry()

    render(<Harness />)
    expect(window.location.search).toContain('industry=city')
  })

  it('re-adds the industry param after an in-app navigation drops it', async () => {
    stubFetch({ '/api/v1/industries': PICKER })
    await bootstrapIndustry()

    render(<Harness />)
    fireEvent.click(screen.getByText('to store'))
    expect(screen.getByText('store page')).toBeTruthy()
    expect(window.location.search).toContain('industry=city')
  })

  it('adopts a fallback-rewritten industry id', async () => {
    // The store switched to the default after an unknown-industry fallback;
    // whatever the address bar said before, QspSync rewrites it to the active id.
    stubFetch({ '/api/v1/industries': PICKER })
    await bootstrapIndustry()
    window.history.replaceState(null, '', '/?industry=ghost')

    render(<Harness />)
    expect(window.location.search).toContain('industry=city')
  })

  it('leaves the URL alone while no industry is resolved', async () => {
    stubFetch({})
    await bootstrapIndustry()
    expect(window.location.search).toBe('')

    render(<Harness />)
    expect(window.location.search).toBe('')
  })
})
