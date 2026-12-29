import React from 'react';
import ReactDOM from 'react-dom/client';
import { BrowserRouter } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import '@radix-ui/themes/styles.css';
import './styles/global.css';
import './i18n';
import App from './App';
import { ThemeProvider } from './providers/ThemeProvider';
import Toaster from './components/Toaster';

const qc = new QueryClient({
  defaultOptions: {
    // networkMode 'always': the edge talks to a LOCAL backend (127.0.0.1:3001),
    // reachable even with no internet. React Query's default 'online' mode gates
    // every query/mutation on navigator.onLine, so when WiFi dropped the Sales
    // list stopped refetching and offline transactions only showed once WiFi
    // returned — even though the backend had already saved them locally. 'always'
    // ignores navigator.onLine so local reads/writes work fully offline.
    queries: { retry: 1, refetchOnWindowFocus: false, staleTime: 5_000, networkMode: 'always' },
    mutations: { networkMode: 'always' },
  },
});

const original = Date.prototype.toLocaleString;
Date.prototype.toLocaleString = function (
  locales?: string | string[],
  options?: Intl.DateTimeFormatOptions,
) {
  return original.call(this, locales ?? 'ru', options);
};

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <QueryClientProvider client={qc}>
      <ThemeProvider>
        <BrowserRouter>
          <App />
          <Toaster />
        </BrowserRouter>
      </ThemeProvider>
    </QueryClientProvider>
  </React.StrictMode>,
);
