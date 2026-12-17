// FR-7: the ?industry= query-string param is the only thing that decides which
// industry this browser tab renders -- no server-side or cookie state. This
// module is the source of truth for the active industry OUTSIDE React (the
// axios client reads getActiveIndustryId() on every request, FR-7.3); the
// React tree subscribes via useIndustryState()/useActiveIndustryId(). The URL
// itself is kept in sync by <QspSync/> -- after mount the router owns history,
// so nothing here touches window.history directly.
import { useSyncExternalStore } from 'react';
import DEFAULT_CONFIG from './defaults';
import { mergeConfig, applyTheme } from './ConfigContext.jsx';

let state = {
  industryId: null, // active industry id; null = unresolved (gateway will default)
  config: DEFAULT_CONFIG,
  industries: [], // picker items [{industry_id, is_default}]
  configVersion: 0, // feed version from the picker -- react-query key part (FR-7.1)
  notice: null, // { missing, showing } -- FR-7.2 dismissible fallback notice
  configError: null, // { industryId, message } -- the active industry's config fetch failed (F2)
};
const listeners = new Set();
let queryClient = null;
let onConfig = null;
let fallbackInFlight = null;
// Monotonic switch sequence: guards switchIndustry against a slower earlier
// response overwriting a newer skin (F2 race). Every switch bumps it; a switch
// that is no longer the latest stops mutating shared state once it notices.
let switchSeq = 0;

function emit(patch) {
  state = { ...state, ...patch };
  for (const listener of [...listeners]) listener();
}

export function getIndustryState() {
  return state;
}

export function getActiveIndustryId() {
  return state.industryId;
}

export function subscribeIndustry(listener) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function useIndustryState() {
  return useSyncExternalStore(subscribeIndustry, getIndustryState, getIndustryState);
}

export function useActiveIndustryId() {
  return useSyncExternalStore(subscribeIndustry, () => state.industryId, () => null);
}

// Test/degenerate-state hook: back to "nothing resolved, baked defaults".
export function resetIndustryStore() {
  queryClient = null;
  onConfig = null;
  fallbackInFlight = null;
  switchSeq = 0;
  emit({ industryId: null, config: DEFAULT_CONFIG, industries: [], configVersion: 0, notice: null, configError: null });
}

// ---------------------------------------------------------------------------
// QSP helpers
// ---------------------------------------------------------------------------

// ?industry=<id> -- trimmed; null when absent/blank. `search` is injectable for
// tests; defaults to the live window.location.search.
export function readQspIndustry(search) {
  const qs = search ?? (typeof window !== 'undefined' ? window.location.search : '');
  const id = new URLSearchParams(qs).get('industry');
  return id && id.trim() ? id.trim() : null;
}

// ---------------------------------------------------------------------------
// Fetching (bare fetch on purpose: these endpoints are industry-exempt at the
// gateway, and going through the axios client would create an import cycle)
// ---------------------------------------------------------------------------

async function fetchJson(url) {
  const headers = { Accept: 'application/json' };
  if (state.industryId) headers['X-Meridian-Industry'] = state.industryId;
  const res = await fetch(url, { headers, cache: 'no-store' });
  if (!res.ok) {
    const err = new Error(`HTTP ${res.status} for ${url}`);
    err.status = res.status;
    try {
      err.body = await res.json();
    } catch {
      // non-JSON error body -- status is enough
    }
    throw err;
  }
  return res.json();
}

// react-query cache layer for the two bootstrap GETs. FR-7.1: the config query
// key is (industry_id, config_version), so a replaced config shows on next load.
function cachedFetch(qc, queryKey, queryFn) {
  if (!qc) return queryFn();
  return qc.fetchQuery({ queryKey, queryFn, staleTime: 0 });
}

async function loadConfigFor(industryId, version) {
  if (!industryId) return DEFAULT_CONFIG;
  try {
    const raw = await cachedFetch(
      queryClient,
      ['industry-config', industryId, version],
      () => fetchJson(`/api/v1/industries/${encodeURIComponent(industryId)}/config`),
    );
    if (state.configError) emit({ configError: null });
    return mergeConfig(DEFAULT_CONFIG, raw);
  } catch (err) {
    // F2: surface the failure instead of silently rendering the default skin.
    // Only while this industry is still the active one -- a switch that already
    // supersedes it is dropped by the switchIndustry race guard, and surfacing
    // its error now would show a stale banner over the newer skin.
    if (state.industryId === industryId) {
      emit({ configError: { industryId, message: err?.message || String(err) } });
    }
    return DEFAULT_CONFIG;
  }
}

// ---------------------------------------------------------------------------
// Bootstrap + industry switching
// ---------------------------------------------------------------------------

// Resolve the active industry from the QSP (falling back to the instance
// default with the FR-7.2 notice), load its config, apply the skin. Always
// resolves -- worst case the baked defaults render (local dev, gateway down).
export async function bootstrapIndustry({ queryClient: qc, onConfig: titleFn } = {}) {
  queryClient = qc ?? null;
  onConfig = titleFn ?? null;

  let picker = null;
  try {
    picker = await cachedFetch(queryClient, ['industries'], () => fetchJson('/api/v1/industries'));
  } catch {
    picker = null;
  }
  const items = Array.isArray(picker?.items) ? picker.items : [];
  const version = picker?.config_version ?? 0;

  // QSP wins when it names a loaded industry; otherwise the default does.
  // An unknown/removed id falls back with the dismissible notice (FR-7.2) --
  // never an error page.
  const qsp = readQspIndustry();
  let industryId = null;
  let notice = null;
  if (items.length > 0) {
    if (qsp && items.some((i) => i.industry_id === qsp)) {
      industryId = qsp;
    } else {
      industryId = (items.find((i) => i.is_default) ?? items[0]).industry_id;
      if (qsp) notice = { missing: qsp, showing: industryId };
    }
  }
  emit({ industryId, industries: items, configVersion: version, notice });

  const config = await loadConfigFor(industryId, version);
  applyTheme(config);
  onConfig?.(config);
  emit({ config });
  return state;
}

// FR-7.7 (header switcher): change the active industry. The QSP rewrite happens
// via <QspSync/> -- this only moves app state. "Changes the QSP and nothing
// else": no server-side state, no cookies.
export async function switchIndustry(industryId) {
  if (!industryId || industryId === state.industryId) return;
  const mySeq = ++switchSeq;
  emit({ industryId, notice: null });
  // Cached entity/journey/analytics data belongs to the previous industry.
  queryClient?.clear();

  let version = state.configVersion;
  try {
    const picker = await cachedFetch(queryClient, ['industries'], () => fetchJson('/api/v1/industries'));
    if (mySeq !== switchSeq) return; // a newer switch took over -- drop this one
    const items = Array.isArray(picker?.items) ? picker.items : [];
    version = picker?.config_version ?? version;
    emit({ industries: items, configVersion: version });
  } catch {
    if (mySeq !== switchSeq) return; // a newer switch took over -- drop this one
    // keep the last known picker list
  }

  const config = await loadConfigFor(industryId, version);
  if (mySeq !== switchSeq) return; // a slower earlier response must not overwrite the newer skin
  applyTheme(config);
  onConfig?.(config);
  emit({ config });
}

// FR-7.2 runtime fallback: an API call came back 400 "Unknown industry" --
// this tab's industry was removed (or renamed) while it was open. Re-resolve
// against a fresh picker, switch to the default, show the notice. Concurrent
// 400s collapse into one fallback.
export async function handleUnknownIndustry400() {
  if (fallbackInFlight) return fallbackInFlight;
  fallbackInFlight = (async () => {
    const missing = state.industryId;
    let items = [];
    let version = 0;
    try {
      const picker = await cachedFetch(queryClient, ['industries'], () => fetchJson('/api/v1/industries'));
      items = Array.isArray(picker?.items) ? picker.items : [];
      version = picker?.config_version ?? 0;
    } catch {
      items = [];
    }
    const fallback = items.find((i) => i.is_default) ?? items[0];
    const industryId = fallback?.industry_id ?? null;
    // One atomic transition: the new industry + the FR-7.2 notice land together.
    emit({
      industryId,
      industries: items,
      configVersion: version,
      notice: missing && industryId && missing !== industryId ? { missing, showing: industryId } : null,
    });
    if (industryId) queryClient?.clear();

    const config = await loadConfigFor(industryId, version);
    applyTheme(config);
    onConfig?.(config);
    emit({ config });
  })().finally(() => {
    fallbackInFlight = null;
  });
  return fallbackInFlight;
}

export function dismissNotice() {
  if (state.notice) emit({ notice: null });
}
