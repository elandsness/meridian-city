import { useEffect } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import { useActiveIndustryId } from '../config/industry.js';

/**
 * FR-7.4: keep ?industry= on every route change. react-router drops search
 * params on <Link>/navigate(), so this watcher mirrors the active industry
 * (the store -- not the URL -- is the source of truth after bootstrap) back
 * into the address bar with a replace navigation. Deep links and refreshes
 * stay stable, and two tabs can show two industries.
 */
export default function QspSync() {
  const navigate = useNavigate();
  const location = useLocation();
  const industryId = useActiveIndustryId();

  useEffect(() => {
    if (!industryId) return;
    const params = new URLSearchParams(location.search);
    if (params.get('industry') === industryId) return;
    params.set('industry', industryId);
    navigate(
      { pathname: location.pathname, search: `?${params.toString()}`, hash: location.hash },
      { replace: true },
    );
  }, [location, industryId, navigate]);

  return null;
}
