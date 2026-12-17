import { switchIndustry, useIndustryState } from '../config/industry.js';

/**
 * FR-7.7: header industry switcher. Lists the loaded industries and changes
 * only the QSP (the store moves; <QspSync/> rewrites the URL) -- no server-side
 * state, no cookies. Available to operators and admins alike: the picker
 * endpoint is public, so there is no role gate here by design.
 */
export default function IndustrySwitcher() {
  const { industryId, industries } = useIndustryState();
  if (!industryId || industries.length === 0) return null;
  return (
    <div className="mt-3">
      <label htmlFor="industry-switcher" className="block text-xs text-gray-500 mb-1">
        Industry
      </label>
      <select
        id="industry-switcher"
        value={industryId}
        onChange={(e) => switchIndustry(e.target.value)}
        className="w-full bg-gray-800 text-gray-200 text-sm rounded px-2 py-1.5 border border-gray-700 focus:outline-none focus:border-cyan-400"
      >
        {industries.map((i) => (
          <option key={i.industry_id} value={i.industry_id}>
            {/* F3.5: prefer the config's company name; fall back to the raw id
                when the overlay has no company.name (display_name is nullable). */}
            {i.display_name || i.industry_id}
            {i.is_default ? ' (default)' : ''}
          </option>
        ))}
      </select>
    </div>
  );
}
