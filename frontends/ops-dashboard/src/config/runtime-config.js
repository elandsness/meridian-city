// FR-1.8: runtime config the Helm chart ships to this SPA (the
// ops-dashboard-nginx-config configmap's runtime-config.json, mounted at the
// nginx html root). It currently carries the public portal's base URL so the
// Admin › Industries table can build "Open portal" links (?industry=<id>).
//
// Fetch happens once per page load; the module caches it. Tests stub
// global.fetch and call resetRuntimeConfig() between cases.

let cached = null;
let inFlight = null;

export function loadRuntimeConfig() {
  if (cached) return Promise.resolve(cached);
  if (inFlight) return inFlight;
  inFlight = fetch('/runtime-config.json', { cache: 'no-store' })
    .then((res) => (res && res.ok ? res.json() : {}))
    .catch(() => ({}))
    .then((cfg) => {
      cached = cfg && typeof cfg === 'object' ? cfg : {};
      inFlight = null;
      return cached;
    })
    .catch(() => {
      // Defensive: a rejected .then above still resolves to {} for callers.
      cached = {};
      inFlight = null;
      return cached;
    });
  return inFlight;
}

// Test seam: back to "nothing loaded".
export function resetRuntimeConfig() {
  cached = null;
  inFlight = null;
}

// The portal's origin with any trailing slashes trimmed, or '' when the
// install did not configure opsDashboard.portalBaseUrl.
export function getPortalBaseUrl() {
  const url = cached && typeof cached.portalBaseUrl === 'string' ? cached.portalBaseUrl.trim() : '';
  return url.replace(/\/+$/, '');
}

// FR-1.8: the display name / "Open portal" link for one industry row.
// null when the install did not configure a portal base URL (the row renders
// the name inert with a hint instead of a broken link).
export function portalLink(industryId) {
  const base = getPortalBaseUrl();
  if (!base) return null;
  return `${base}/?industry=${encodeURIComponent(industryId)}`;
}

// FR-1.8: the "Open command center" link -- the command center IS this app,
// so it is same-origin by construction.
export function commandCenterLink(industryId) {
  const origin = typeof window !== 'undefined' && window.location ? window.location.origin : '';
  return `${origin}/?industry=${encodeURIComponent(industryId)}`;
}