import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  commandCenterLink,
  getPortalBaseUrl,
  loadRuntimeConfig,
  portalLink,
  resetRuntimeConfig,
} from '../runtime-config.js';

// FR-1.8: the Admin table's picker links. The portal base URL ships via the
// chart's runtime-config.json; these helpers build the links.

beforeEach(() => {
  resetRuntimeConfig();
  window.history.replaceState(null, '', '/');
});

afterEach(() => {
  resetRuntimeConfig();
  vi.unstubAllGlobals();
});

describe('portalLink', () => {
  it('is null until the runtime config says otherwise', () => {
    expect(portalLink('city')).toBeNull();
  });

  it('builds the ?industry= link once a base URL is configured', async () => {
    global.fetch = vi.fn(async () => ({ ok: true, json: async () => ({ portalBaseUrl: 'http://city.example' }) }));
    await loadRuntimeConfig();
    expect(portalLink('city')).toBe('http://city.example/?industry=city');
    expect(portalLink('airport intl')).toBe('http://city.example/?industry=airport%20intl');
  });

  it('tolerates trailing slashes and whitespace in the configured base', async () => {
    global.fetch = vi.fn(async () => ({ ok: true, json: async () => ({ portalBaseUrl: '  http://city.example/// ' }) }));
    await loadRuntimeConfig();
    expect(portalLink('city')).toBe('http://city.example/?industry=city');
  });
});

describe('commandCenterLink', () => {
  it('is same-origin by construction', () => {
    const link = commandCenterLink('city');
    expect(link.startsWith(`${window.location.origin}/?industry=`)).toBe(true);
  });
});

describe('loadRuntimeConfig', () => {
  it('degrades to an empty config when the fetch fails', async () => {
    global.fetch = vi.fn(async () => { throw new Error('down'); });
    await loadRuntimeConfig();
    expect(getPortalBaseUrl()).toBe('');
    expect(portalLink('city')).toBeNull();
  });

  it('degrades to an empty config on a non-ok response', async () => {
    global.fetch = vi.fn(async () => ({ ok: false, status: 404 }));
    await loadRuntimeConfig();
    expect(getPortalBaseUrl()).toBe('');
  });

  it('caches: the fetch happens once per page load', async () => {
    const fetchMock = vi.fn(async () => ({ ok: true, json: async () => ({ portalBaseUrl: 'http://city.example' }) }));
    global.fetch = fetchMock;
    await Promise.all([loadRuntimeConfig(), loadRuntimeConfig()]);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(getPortalBaseUrl()).toBe('http://city.example');
  });
});