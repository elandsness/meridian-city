import client from './client.js';

/**
 * Admin-area API helpers (FR-1, FR-2.5, FR-9.7).
 *
 * All industry-config routes go through the gateway's role-gated proxy:
 *   /api/v1/demo-control/industries/*  (requiresRole admin, AC-9)
 *   /api/v1/demo-control/admin/password (requiresRole admin)
 *
 * Responses are unwrapped defensively (docs/API_CONVENTIONS.md): the frontends
 * have no error boundaries, so one bad shape must not blank the page.
 */

const BASE = '/api/v1/demo-control';

export async function listIndustries() {
  const res = await client.get(`${BASE}/industries`);
  const d = res.data;
  const items = Array.isArray(d) ? d : d?.items ?? [];
  return { items, config_version: d?.config_version ?? null };
}

/** Upload an industry overlay. `yamlText` is the raw file content. */
export async function uploadIndustry(yamlText) {
  const res = await client.post(`${BASE}/industries`, yamlText, {
    headers: { 'Content-Type': 'text/yaml' },
    // Validation errors (400) carry the field paths — let the caller show them.
    validateStatus: (s) => (s >= 200 && s < 300) || s === 400 || s === 409 || s === 413,
  });
  return res.data;
}

export async function setDefaultIndustry(id) {
  const res = await client.post(`${BASE}/industries/${encodeURIComponent(id)}/default`);
  return res.data;
}

export async function removeIndustry(id) {
  const res = await client.delete(`${BASE}/industries/${encodeURIComponent(id)}`);
  return res.data;
}

/** FR-2.5: retry a failed (or never-started) provision. Idempotent. */
export async function retryProvision(id) {
  const res = await client.post(`${BASE}/industries/${encodeURIComponent(id)}/provision`);
  return res.data;
}

/** FR-9.7: change the admin password. The response carries a fresh JWT
 *  (session_version bumped) — the caller must persist it. */
export async function changeAdminPassword(currentPassword, newPassword) {
  const res = await client.post(`${BASE}/admin/password`, {
    current_password: currentPassword,
    new_password: newPassword,
  });
  return res.data;
}

/** FR-5.6 (R3): the purge retry queue — pending/failed industry purges.
 *  Non-empty means a schema service has not confirmed a removal's purge yet;
 *  demo-control retries with backoff until every target confirms. */
export async function listPurgeQueue() {
  const res = await client.get(`${BASE}/admin/purge-queue`);
  const d = res.data;
  return Array.isArray(d) ? d : d?.items ?? [];
}
