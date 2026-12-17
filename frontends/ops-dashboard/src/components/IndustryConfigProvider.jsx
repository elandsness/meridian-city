import { ConfigProvider } from '../config/ConfigContext.jsx';
import { useIndustryState } from '../config/industry.js';

// FR-7.5: the config context tracks the active industry. When the industry
// store swaps (FR-7.2 fallback, or the header switcher, FR-7.7), every
// useConfig()/useT() consumer re-renders with the new skin -- theme colors,
// terminology and the company name all come from the fetched config.
export default function IndustryConfigProvider({ children }) {
  const { config } = useIndustryState();
  return <ConfigProvider value={config}>{children}</ConfigProvider>;
}
