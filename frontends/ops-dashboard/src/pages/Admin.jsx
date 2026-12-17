import React, { useEffect, useRef, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  listIndustries,
  uploadIndustry,
  setDefaultIndustry,
  removeIndustry,
  retryProvision,
  changeAdminPassword,
  listPurgeQueue,
} from '../api/industries.js';
import { useAuth } from '../context/AuthContext.jsx';
import { commandCenterLink, loadRuntimeConfig, portalLink } from '../config/runtime-config.js';

/**
 * Admin area (FR-1, FR-2.5, FR-9.7): the Demo Config Manager (Industries tab)
 * and the admin Account tab. Role-gated at the route (App.jsx) and again here;
 * the gateway enforces the same check server-side (AC-9) — a customer or
 * operator token gets 403 from the API even if this UI is bypassed.
 */

const STATUS_STYLES = {
  active: 'bg-emerald-400/10 text-emerald-300 border-emerald-400/30',
  provisioning: 'bg-cyan-400/10 text-cyan-300 border-cyan-400/30 animate-pulse',
  validating: 'bg-amber-400/10 text-amber-300 border-amber-400/30',
  provisioning_failed: 'bg-rose-400/10 text-rose-300 border-rose-400/30',
  removing: 'bg-gray-400/10 text-gray-300 border-gray-400/30 animate-pulse',
  removal_failed: 'bg-rose-400/10 text-rose-300 border-rose-400/30',
};

// Removal is two-phase: the row stays until its Dynatrace objects are deleted.
const REMOVAL_STATES = new Set(['removing', 'removal_failed']);

// FR-1.8: copy button for the Segment name. Tries the async clipboard API
// (secure contexts / localhost), falls back to the legacy execCommand path
// for plain-http LB origins, and never throws.
function CopyButton({ text }) {
  const [copied, setCopied] = useState(false);
  async function copy() {
    try {
      if (navigator.clipboard && navigator.clipboard.writeText) {
        await navigator.clipboard.writeText(text);
      } else {
        const ta = document.createElement('textarea');
        ta.value = text;
        ta.style.position = 'fixed';
        ta.style.opacity = '0';
        document.body.appendChild(ta);
        ta.select();
        document.execCommand('copy');
        ta.remove();
      }
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      // Clipboard unavailable: the name stays selectable text.
    }
  }
  return (
    <button
      className="ml-1 text-[11px] text-gray-500 hover:text-cyan-400 underline"
      onClick={copy}
      title="Copy the Segment name"
    >
      {copied ? 'copied' : 'copy'}
    </button>
  );
}

function StatusBadge({ status }) {
  const cls = STATUS_STYLES[status] || 'bg-gray-400/10 text-gray-300 border-gray-400/30';
  return (
    <span className={`inline-block text-[11px] font-semibold uppercase tracking-wide border rounded-full px-2 py-0.5 ${cls}`}>
      {status || 'unknown'}
    </span>
  );
}

function errMessage(err, fallback) {
  const d = err?.response?.data;
  if (d && typeof d === 'object') {
    const parts = [d.message, Array.isArray(d.errors) && d.errors.length ? d.errors.join('; ') : null];
    const text = parts.filter(Boolean).join(' — ');
    if (text) return text;
  }
  return err?.message || fallback;
}

// ---------------------------------------------------------------- Industries

function IndustriesTab() {
  const qc = useQueryClient();
  const fileRef = useRef(null);
  const [uploadError, setUploadError] = useState('');
  const [uploadNote, setUploadNote] = useState('');
  const [rowError, setRowError] = useState(null); // {id, message}
  const [expandedLog, setExpandedLog] = useState(null);
  const [confirmRemove, setConfirmRemove] = useState(null);
  const [, setRuntimeLoaded] = useState(false);

  // FR-1.8: the portal base URL ships via the chart's runtime-config.json;
  // once loaded, the table renders "Open portal" links (portalLink() reads
  // the module cache, so a re-render is all it takes).
  useEffect(() => {
    let on = true;
    loadRuntimeConfig().then(() => { if (on) setRuntimeLoaded(true); });
    return () => { on = false; };
  }, []);

  const { data, isLoading, error } = useQuery({
    queryKey: ['admin-industries'],
    queryFn: listIndustries,
    // Provisioning is asynchronous (Kubernetes Job): poll quickly while any
    // row is still in flight, slowly once everything settled.
    refetchInterval: (query) => {
      const items = query?.state?.data?.items ?? [];
      const inFlight = items.some((r) => ['provisioning', 'validating', 'removing'].includes(r.status));
      return inFlight ? 4000 : 15000;
    },
  });

  const items = data?.items ?? [];

  // FR-5.6 (R3): purge retry queue visibility -- pending entries mean a schema
  // service has not confirmed a removal's purge yet (demo-control keeps
  // retrying with backoff). Poll quickly while anything is pending.
  const { data: purgeItemsData } = useQuery({
    queryKey: ['admin-purge-queue'],
    queryFn: listPurgeQueue,
    refetchInterval: (query) => {
      const entries = query?.state?.data ?? [];
      return entries.length > 0 ? 4000 : 15000;
    },
  });
  const purgeItems = purgeItemsData ?? [];

  async function onUploadFile(e) {
    const file = e.target.files?.[0];
    e.target.value = ''; // allow re-uploading the same file
    if (!file) return;
    setUploadError('');
    setUploadNote('');
    try {
      const text = await file.text();
      const summary = await uploadIndustry(text);
      setUploadNote(`Loaded "${summary.industry_id}"${summary.replaced ? ' (replaced existing config)' : ''} — status: ${summary.status}. Provisioning runs as a Job; watch the status column.`);
      qc.invalidateQueries({ queryKey: ['admin-industries'] });
    } catch (err) {
      setUploadError(errMessage(err, 'Upload failed'));
    }
  }

  const setDefaultMut = useMutation({
    mutationFn: (id) => setDefaultIndustry(id),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['admin-industries'] }),
    onError: (err) => setRowError({ id: null, message: errMessage(err, 'Could not set default') }),
  });

  const removeMut = useMutation({
    mutationFn: (id) => removeIndustry(id),
    onSuccess: () => {
      setRowError(null);
      setConfirmRemove(null);
      qc.invalidateQueries({ queryKey: ['admin-industries'] });
    },
    onError: (err) => setRowError({ id: null, message: errMessage(err, 'Could not remove industry') }),
  });

  const retryMut = useMutation({
    mutationFn: (id) => retryProvision(id),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['admin-industries'] }),
    onError: (err) => setRowError({ id: null, message: errMessage(err, 'Could not retry') }),
  });

  return (
    <div className="space-y-4">
      {/* Upload */}
      <div className="bg-gray-900 rounded-xl border border-gray-800 p-4">
        <h2 className="text-sm font-semibold text-white mb-1">Upload industry config</h2>
        <p className="text-xs text-gray-500 mb-3">
          A values-&lt;industry&gt;.yaml overlay (FR-1.1). Uploading the same <code>industry.id</code> replaces
          that config in place; the first config ever loaded becomes the default (FR-1.9).
        </p>
        <div className="flex items-center gap-3">
          <input ref={fileRef} type="file" accept=".yaml,.yml,text/yaml" onChange={onUploadFile}
            className="text-xs text-gray-400 file:mr-3 file:px-3 file:py-1.5 file:rounded-lg file:border-0 file:bg-cyan-600 file:text-white file:cursor-pointer hover:file:bg-cyan-500" />
          {uploadNote && <p className="text-xs text-emerald-400">{uploadNote}</p>}
        </div>
        {uploadError && (
          <p className="mt-2 text-xs text-rose-400 bg-rose-400/10 border border-rose-400/20 rounded-lg px-3 py-2 whitespace-pre-wrap">{uploadError}</p>
        )}
      </div>

      {rowError && (
        <p className="text-xs text-rose-400 bg-rose-400/10 border border-rose-400/20 rounded-lg px-3 py-2">
          {rowError.message}{' '}
          <button className="underline" onClick={() => setRowError(null)}>dismiss</button>
        </p>
      )}

      {/* FR-5.6 (R3): purge retry queue -- visible failure state for removals
          whose business rows a schema service has not confirmed yet. */}
      {purgeItems.length > 0 && (
        <div className="bg-gray-900 rounded-xl border border-amber-400/30 p-4">
          <h2 className="text-sm font-semibold text-amber-300 mb-1">
            Purge queue — {purgeItems.length} unconfirmed
          </h2>
          <p className="text-xs text-gray-500 mb-3">
            Business rows of removed industries are purged from the schema services and retried
            until every target confirms. These have not confirmed yet; demo-control keeps retrying.
          </p>
          <table className="w-full text-xs">
            <thead>
              <tr className="text-left text-[11px] uppercase tracking-wide text-gray-500 border-b border-gray-800">
                <th className="px-3 py-2">Industry</th>
                <th className="px-3 py-2">Service</th>
                <th className="px-3 py-2">Attempts</th>
                <th className="px-3 py-2">Last error</th>
                <th className="px-3 py-2">Next retry</th>
              </tr>
            </thead>
            <tbody>
              {purgeItems.map((entry) => (
                <tr key={`${entry.industry_id}:${entry.target}`} className="border-b border-gray-800/60">
                  <td className="px-3 py-2 text-white font-medium">{entry.industry_id}</td>
                  <td className="px-3 py-2 text-gray-400">{entry.target}</td>
                  <td className="px-3 py-2 text-gray-400">{entry.attempts}</td>
                  <td className="px-3 py-2 text-rose-400/80 font-mono">{entry.last_error || '—'}</td>
                  <td className="px-3 py-2 text-gray-500">
                    {entry.next_attempt_at ? new Date(entry.next_attempt_at).toLocaleTimeString() : '—'}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {/* Table */}
      <div className="bg-gray-900 rounded-xl border border-gray-800 overflow-x-auto">
        <table className="w-full text-sm">
          <thead>
            <tr className="text-left text-[11px] uppercase tracking-wide text-gray-500 border-b border-gray-800">
              <th className="px-4 py-3">Industry</th>
              <th className="px-4 py-3">Status</th>
              <th className="px-4 py-3">Default</th>
              <th className="px-4 py-3">Entities / Flows</th>
              <th className="px-4 py-3">RUM frontend</th>
              <th className="px-4 py-3">Segment</th>
              <th className="px-4 py-3">Open</th>
              <th className="px-4 py-3">Uploaded</th>
              <th className="px-4 py-3">Actions</th>
            </tr>
          </thead>
          <tbody>
            {isLoading && (
              <tr><td colSpan={9} className="px-4 py-6 text-gray-500">Loading…</td></tr>
            )}
            {error && !isLoading && (
              <tr><td colSpan={9} className="px-4 py-6 text-rose-400">{errMessage(error, 'Could not load industry configs')}</td></tr>
            )}
            {!isLoading && !error && items.length === 0 && (
              <tr><td colSpan={9} className="px-4 py-6 text-gray-500">No industry configs loaded yet.</td></tr>
            )}
            {items.map((row) => (
              <React.Fragment key={row.industry_id}>
                <tr className="border-b border-gray-800/60 hover:bg-gray-800/40">
                  <td className="px-4 py-3">
                    <div className="text-white font-medium">{row.industry_id}</div>
                    {row.display_name && (portalLink(row.industry_id) ? (
                      // FR-1.8: the display name IS the picker's portal link.
                      <a href={portalLink(row.industry_id)} className="text-xs text-gray-500 hover:text-cyan-400 underline" title={`Open the portal for ${row.industry_id}`}>
                        {row.display_name}
                      </a>
                    ) : (
                      <div className="text-xs text-gray-500">{row.display_name}</div>
                    ))}
                  </td>
                  <td className="px-4 py-3">
                    <StatusBadge status={row.status} />
                    {row.provisioning_log !== undefined && row.provisioning_log && (
                      <button
                        className="ml-2 text-[11px] text-gray-500 hover:text-cyan-400 underline"
                        onClick={() => setExpandedLog(expandedLog === row.industry_id ? null : row.industry_id)}
                      >
                        {expandedLog === row.industry_id ? 'hide log' : 'log'}
                      </button>
                    )}
                  </td>
                  <td className="px-4 py-3">
                    {row.is_default ? (
                      <span className="text-amber-300 text-xs font-semibold">★ default</span>
                    ) : REMOVAL_STATES.has(row.status) ? (
                      <span className="text-gray-600 text-xs">—</span>
                    ) : (
                      <button
                        className="text-xs text-gray-500 hover:text-amber-300 underline"
                        onClick={() => setDefaultMut.mutate(row.industry_id)}
                      >
                        make default
                      </button>
                    )}
                  </td>
                  <td className="px-4 py-3 text-gray-400 text-xs">{row.entity_count} / {row.flow_count}</td>
                  <td className="px-4 py-3 text-gray-500 text-xs font-mono">{row.rum_frontend_id || '—'}</td>
                  <td className="px-4 py-3 text-gray-500 text-xs font-mono">
                    {row.segment_name || '—'}
                    {row.segment_name && <CopyButton text={row.segment_name} />}
                  </td>
                  <td className="px-4 py-3">
                    <div className="flex items-center gap-3 text-xs">
                      {portalLink(row.industry_id) ? (
                        <a href={portalLink(row.industry_id)} className="text-cyan-400 hover:text-cyan-300 underline" title={`Open the portal for ${row.industry_id}`}>
                          portal
                        </a>
                      ) : (
                        <span className="text-gray-600" title="opsDashboard.portalBaseUrl is not set — the chart cannot know the portal's external address">
                          portal
                        </span>
                      )}
                      <a href={commandCenterLink(row.industry_id)} className="text-cyan-400 hover:text-cyan-300 underline" title={`Open the command center for ${row.industry_id}`}>
                        command center
                      </a>
                    </div>
                  </td>
                  <td className="px-4 py-3 text-gray-500 text-xs">
                    {row.uploaded_by || '—'}
                    {row.uploaded_at && <div>{new Date(row.uploaded_at).toLocaleString()}</div>}
                  </td>
                  <td className="px-4 py-3">
                    <div className="flex items-center gap-3 text-xs">
                      {(row.status === 'provisioning_failed' || row.status === 'validating') && (
                        <button className="text-cyan-400 hover:text-cyan-300 underline" onClick={() => retryMut.mutate(row.industry_id)}>
                          retry provisioning
                        </button>
                      )}
                      {row.status === 'removal_failed' && (
                        <button className="text-rose-400 hover:text-rose-300 underline" onClick={() => retryMut.mutate(row.industry_id)}>
                          retry removal
                        </button>
                      )}
                      {row.status === 'removing' && (
                        <span className="text-gray-500 text-[11px]">deleting Dynatrace objects…</span>
                      )}
                      {!row.is_default && !REMOVAL_STATES.has(row.status) && (
                        confirmRemove === row.industry_id ? (
                          <span className="flex items-center gap-2">
                            <button className="text-rose-400 hover:text-rose-300 underline" onClick={() => removeMut.mutate(row.industry_id)}>
                              confirm remove
                            </button>
                            <button className="text-gray-500 hover:text-gray-300 underline" onClick={() => setConfirmRemove(null)}>
                              cancel
                            </button>
                          </span>
                        ) : (
                          <button
                            className="text-gray-500 hover:text-rose-400 underline"
                            onClick={() => setConfirmRemove(row.industry_id)}
                          >
                            remove
                          </button>
                        )
                      )}
                      {row.is_default && <span className="text-gray-600 text-[11px]">(default cannot be removed)</span>}
                    </div>
                  </td>
                </tr>
                {expandedLog === row.industry_id && (
                  <tr className="border-b border-gray-800/60">
                    <td colSpan={9} className="px-4 py-2">
                      <pre className="text-[11px] text-gray-400 bg-gray-950 rounded-lg p-3 max-h-64 overflow-auto whitespace-pre-wrap">
                        {row.provisioning_log || '(no log)'}
                      </pre>
                    </td>
                  </tr>
                )}
              </React.Fragment>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}

// ------------------------------------------------------------------ Account

function AccountTab() {
  const { user } = useAuth();
  const [currentPassword, setCurrentPassword] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [msg, setMsg] = useState(null); // {kind: 'ok'|'err', text}

  const changeMut = useMutation({
    mutationFn: () => changeAdminPassword(currentPassword, newPassword),
    onSuccess: (data) => {
      // FR-9.7: the response carries a freshly signed JWT (session_version
      // bumped) — persist it or the next request uses the stale token.
      if (data?.token) localStorage.setItem('ops_token', data.token);
      setMsg({ kind: 'ok', text: `Password changed (session_version ${data?.session_version ?? '?'}). Reloading…` });
      setCurrentPassword('');
      setNewPassword('');
      setConfirmPassword('');
      setTimeout(() => window.location.reload(), 1200);
    },
    onError: (err) => setMsg({ kind: 'err', text: errMessage(err, 'Password change failed') }),
  });

  function handleSubmit(e) {
    e.preventDefault();
    setMsg(null);
    if (newPassword.length < 20) {
      setMsg({ kind: 'err', text: 'New password must be at least 20 characters (FR-9.2).' });
      return;
    }
    if (newPassword !== confirmPassword) {
      setMsg({ kind: 'err', text: 'New passwords do not match.' });
      return;
    }
    changeMut.mutate();
  }

  const inputCls = 'w-full bg-gray-800 border border-gray-700 rounded-lg px-3 py-2 text-white text-sm placeholder-gray-600 focus:outline-none focus:border-cyan-500';

  return (
    <div className="max-w-lg space-y-4">
      <div className="bg-gray-900 rounded-xl border border-gray-800 p-4">
        <h2 className="text-sm font-semibold text-white mb-2">Signed in as</h2>
        <p className="text-xs text-gray-400">
          <span className="text-white font-medium">{user?.username ?? 'unknown'}</span>
          {user?.role ? <span className="ml-2 text-gray-500">(role: {user.role})</span> : null}
          {user?.session_version != null ? <span className="ml-2 text-gray-500">session_version: {user.session_version}</span> : null}
        </p>
      </div>

      <form onSubmit={handleSubmit} className="bg-gray-900 rounded-xl border border-gray-800 p-4 space-y-3">
        <h2 className="text-sm font-semibold text-white">Change admin password</h2>
        <p className="text-xs text-gray-500">
          Changing the password bumps the session version (FR-9.7); other sessions holding the old
          password are re-keyed. Forgot it? The login screen shows the reset script (FR-9.9).
        </p>
        <div>
          <label className="block text-xs text-gray-400 mb-1 uppercase tracking-wide">Current password</label>
          <input type="password" value={currentPassword} onChange={(e) => setCurrentPassword(e.target.value)}
            required autoComplete="current-password" className={inputCls} />
        </div>
        <div>
          <label className="block text-xs text-gray-400 mb-1 uppercase tracking-wide">New password (min 20 chars)</label>
          <input type="password" value={newPassword} onChange={(e) => setNewPassword(e.target.value)}
            required minLength={20} autoComplete="new-password" className={inputCls} />
        </div>
        <div>
          <label className="block text-xs text-gray-400 mb-1 uppercase tracking-wide">Confirm new password</label>
          <input type="password" value={confirmPassword} onChange={(e) => setConfirmPassword(e.target.value)}
            required minLength={20} autoComplete="new-password" className={inputCls} />
        </div>
        {msg && (
          <p className={`text-xs rounded-lg px-3 py-2 border ${msg.kind === 'ok' ? 'text-emerald-400 bg-emerald-400/10 border-emerald-400/20' : 'text-rose-400 bg-rose-400/10 border-rose-400/20'}`}>
            {msg.text}
          </p>
        )}
        <button type="submit" disabled={changeMut.isPending}
          className="w-full bg-cyan-600 hover:bg-cyan-500 disabled:opacity-50 text-white font-semibold rounded-lg py-2 text-sm transition-colors">
          {changeMut.isPending ? 'Changing…' : 'Change password'}
        </button>
      </form>
    </div>
  );
}

// --------------------------------------------------------------------- page

export default function Admin() {
  const { user } = useAuth();
  const [tab, setTab] = useState('industries');

  if (user?.role !== 'admin') {
    return (
      <div className="p-6">
        <div className="bg-gray-900 rounded-xl border border-gray-800 p-6 max-w-lg">
          <h1 className="text-lg font-bold text-white mb-2">Admin area</h1>
          <p className="text-sm text-gray-400">
            The admin role is required. Sign in with the admin account (the gateway enforces
            this server-side — AC-9).
          </p>
        </div>
      </div>
    );
  }

  return (
    <div className="p-6 space-y-4">
      <div className="flex items-center justify-between">
        <h1 className="text-xl font-bold text-white">Admin</h1>
        <div className="flex gap-1 bg-gray-900 rounded-lg border border-gray-800 p-1">
          {[
            ['industries', 'Industries'],
            ['account', 'Account'],
          ].map(([key, label]) => (
            <button
              key={key}
              onClick={() => setTab(key)}
              className={`px-3 py-1.5 rounded-md text-xs font-semibold transition-colors ${
                tab === key ? 'bg-cyan-600 text-white' : 'text-gray-400 hover:text-white'
              }`}
            >
              {label}
            </button>
          ))}
        </div>
      </div>
      {tab === 'industries' ? <IndustriesTab /> : <AccountTab />}
    </div>
  );
}
