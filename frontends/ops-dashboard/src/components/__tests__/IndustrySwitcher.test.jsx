import { fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import IndustrySwitcher from '../IndustrySwitcher.jsx';
import {
  bootstrapIndustry,
  getActiveIndustryId,
  getIndustryState,
  resetIndustryStore,
} from '../../config/industry.js';

const PICKER = {
  items: [
    { industry_id: 'city', is_default: true },
    { industry_id: 'airport' },
    { industry_id: 'energy' },
  ],
  config_version: 7,
};

function stubFetch(routes) {
  global.fetch = vi.fn(async (url) => {
    if (Object.prototype.hasOwnProperty.call(routes, url)) {
      return { ok: true, status: 200, json: async () => routes[url] };
    }
    return { ok: false, status: 404, json: async () => ({}) };
  });
}

beforeEach(() => {
  resetIndustryStore();
  window.history.replaceState(null, '', '/');
});

describe('IndustrySwitcher (FR-7.7)', () => {
  it('renders nothing while no industry is resolved', () => {
    render(<IndustrySwitcher />);
    expect(screen.queryByLabelText('Industry')).toBeNull();
  });

  it('lists the loaded industries with the active one selected', async () => {
    stubFetch({ '/api/v1/industries': PICKER });
    await bootstrapIndustry();

    render(<IndustrySwitcher />);
    const select = screen.getByLabelText('Industry');
    expect(select.value).toBe('city');
    const options = Array.from(select.options).map((o) => o.value);
    expect(options).toEqual(['city', 'airport', 'energy']);
    // The default industry is identifiable in the list.
    expect(select.options[0].textContent).toContain('(default)');
  });

  it('changing the selection switches the industry (and re-skins the app)', async () => {
    stubFetch({
      '/api/v1/industries': PICKER,
      '/api/v1/industries/energy/config': { company: { name: 'PowerUnlimited', short: 'PU' } },
    });
    await bootstrapIndustry();

    render(<IndustrySwitcher />);
    fireEvent.change(screen.getByLabelText('Industry'), { target: { value: 'energy' } });

    await vi.waitFor(() => expect(getActiveIndustryId()).toBe('energy'));
    // The config re-skin lands in a second transition (fetch -> merge -> emit).
    await vi.waitFor(() => expect(getIndustryState().config.company.name).toBe('PowerUnlimited'));
  });

  it('does nothing when the picker is empty (degenerate state)', async () => {
    stubFetch({ '/api/v1/industries': { items: [], config_version: 0 } });
    await bootstrapIndustry();

    render(<IndustrySwitcher />);
    expect(screen.queryByLabelText('Industry')).toBeNull();
    expect(getActiveIndustryId()).toBeNull();
  });
});
