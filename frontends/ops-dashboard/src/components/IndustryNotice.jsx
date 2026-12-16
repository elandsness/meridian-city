import { dismissNotice, useIndustryState } from '../config/industry.js';

// FR-7.2: dismissible notice shown when the URL's ?industry= named an industry
// that isn't loaded (removed, or never existed) and the tab fell back to the
// instance default. Rendered app-wide (entrypoint), including /login.
export default function IndustryNotice() {
  const { notice } = useIndustryState();
  if (!notice) return null;
  return (
    <div
      role="status"
      className="fixed inset-x-0 top-0 z-50 flex items-center justify-center gap-3 border-b border-amber-300 bg-amber-50 px-4 py-2 text-sm text-amber-900"
    >
      <span>
        <strong>{notice.missing}</strong> isn&apos;t loaded; showing <strong>{notice.showing}</strong>
      </span>
      <button
        type="button"
        onClick={dismissNotice}
        aria-label="Dismiss notice"
        className="rounded px-2 py-0.5 font-semibold text-amber-700 hover:bg-amber-100"
      >
        &times;
      </button>
    </div>
  );
}
