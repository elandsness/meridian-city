import axios from 'axios';
import { reportError } from '../lib/rum.js';
import { getActiveIndustryId, handleUnknownIndustry400 } from '../config/industry.js';

const client = axios.create({
  baseURL: import.meta.env.VITE_API_BASE_URL || '',
});

client.interceptors.request.use((config) => {
  const token = localStorage.getItem('ops_token');
  if (token) {
    config.headers.Authorization = `Bearer ${token}`;
  }
  // FR-7.3: the active industry rides on X-Meridian-Industry, never as a query
  // param -- the QSP itself must not reach a backend. The gateway validates the
  // header (unknown id -> 400) and fills the default when it is absent.
  const industryId = getActiveIndustryId();
  if (industryId) {
    config.headers['X-Meridian-Industry'] = industryId;
  }
  return config;
});

client.interceptors.response.use(
  (response) => response,
  (error) => {
    const status = error.response?.status;
    if (status === 400 && error.response?.data?.error === 'Unknown industry') {
      // FR-7.2: this tab's industry was removed while it was open. The store
      // re-resolves against a fresh picker, switches to the default, rewrites
      // the QSP (via QspSync) and shows the dismissible notice; cached queries
      // are cleared so mounted widgets refetch under the new industry.
      handleUnknownIndustry400();
    } else if (status === 401) {
      localStorage.removeItem('ops_token');
      localStorage.removeItem('ops_user');
      // FR-7.4: keep ?industry= across the (full-page) route change to /login.
      window.location.href = loginRedirectUrl();
    } else if (status >= 500) {
      reportError(error);
    }
    return Promise.reject(error);
  }
);

// Pure + exported for tests: the /login target with the active industry's QSP.
export function loginRedirectUrl() {
  const industryId = getActiveIndustryId();
  return `/login${industryId ? `?industry=${encodeURIComponent(industryId)}` : ''}`;
}

export default client;
