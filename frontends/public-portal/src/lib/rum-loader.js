// FR-7.6: public-portal loads its RUM agent at runtime from the fetched
// industry config (config.rum_tag) instead of relying on a static nginx
// sub_filter snippet. The platform manual-insertion-tags API answers with a
// raw <script ...></script> element; scripts inserted via innerHTML never
// execute, so we recreate it as a real script element and append it to <head>
// — before the app renders (bootstrapIndustry resolves the config first).
//
// One agent per page load: the injected-once guard means the first tag that
// arrives wins. The public portal has no industry switcher (FR-7.2) — the
// ?industry= QSP fixes the industry for the tab's lifetime, so sessions from
// ?industry=a land in industry a's frontend (AC-10) per page load. The
// runtime fallback path (an industry removed while the tab is open) keeps the
// first agent rather than double-initializing the RUM runtime.

let injectedEl = null

export function loadRumTag(tagHtml) {
  if (injectedEl) return false
  if (typeof tagHtml !== 'string' || !tagHtml.trim()) return false
  try {
    const doc = new DOMParser().parseFromString(tagHtml.trim(), 'text/html')
    const script = doc.querySelector('script[src]')
    if (!script) return false
    const el = document.createElement('script')
    el.setAttribute('src', script.getAttribute('src'))
    const crossOrigin = script.getAttribute('crossorigin')
    if (crossOrigin) el.setAttribute('crossorigin', crossOrigin)
    document.head.appendChild(el)
    injectedEl = el
    return true
  } catch {
    return false
  }
}

// Test hook: remove whatever was injected and reset the guard.
export function resetRumLoader() {
  if (injectedEl && injectedEl.parentNode) injectedEl.parentNode.removeChild(injectedEl)
  injectedEl = null
}