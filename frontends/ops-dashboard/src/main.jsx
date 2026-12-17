import React from 'react';
import ReactDOM from 'react-dom/client';
import { BrowserRouter } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import App from './App.jsx';
import IndustryConfigProvider from './components/IndustryConfigProvider.jsx';
import IndustryNotice from './components/IndustryNotice.jsx';
import QspSync from './components/QspSync.jsx';
import { bootstrapIndustry } from './config/industry.js';
import './index.css';

const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      staleTime: 30_000,
      // This is a demo platform meant to run on unattended/background screens
      // (a monitor at a booth, a tab behind the presenter's terminal) -- the
      // TanStack Query default of pausing refetchInterval polling once the tab
      // loses OS focus would silently freeze every live widget (transit map,
      // entity maps, flight status) until someone manually reloads the page.
      refetchIntervalInBackground: true,
    },
  },
});

// FR-7.1/7.2: resolve the active industry from the ?industry= QSP (falling back
// to the instance default with a dismissible notice), fetch its config through
// react-query under the (industry_id, config_version) key, apply the skin, then
// render. bootstrapIndustry never rejects -- worst case the baked defaults show.
bootstrapIndustry({
  queryClient,
  onConfig: (config) => {
    document.title = `${config.company?.short ?? 'Meridian City'} Ops Dashboard`;
  },
}).finally(() => {
  ReactDOM.createRoot(document.getElementById('root')).render(
    <React.StrictMode>
      <IndustryConfigProvider>
        <QueryClientProvider client={queryClient}>
          <BrowserRouter>
            <QspSync />
            <IndustryNotice />
            <App />
          </BrowserRouter>
        </QueryClientProvider>
      </IndustryConfigProvider>
    </React.StrictMode>
  );
});
