import axios, { AxiosError } from 'axios';

export const api = axios.create({
  baseURL: '/api',
  withCredentials: true,
});

let refreshing: Promise<any> | null = null;

api.interceptors.response.use(
  (r) => r,
  async (err: AxiosError) => {
    const status = err.response?.status;
    const original: any = err.config;
    const url: string = original?.url ?? '';

    // Don't try to refresh on auth-only endpoints
    const skipRefresh =
      url.endsWith('/auth/login') ||
      url.endsWith('/auth/refresh') ||
      url.endsWith('/auth/logout');

    if (status === 401 && !original?._retry && !skipRefresh) {
      original._retry = true;
      try {
        refreshing ||= api.post('/auth/refresh').finally(() => (refreshing = null));
        await refreshing;
        return api(original);
      } catch (refreshErr) {
        // Only force re-login when the refresh was genuinely AUTH-rejected (the
        // token is invalid / reused / expired). A network error, timeout, or 5xx
        // (e.g. the backend momentarily saturated, or flaky WiFi) must NOT log the
        // operator out — that was a frequent "random logout while working" cause.
        // Keep the session; the next request retries the refresh.
        const rs = (refreshErr as AxiosError)?.response?.status;
        if (
          (rs === 401 || rs === 403) &&
          typeof window !== 'undefined' &&
          !window.location.pathname.startsWith('/login')
        ) {
          window.location.href = '/login';
        }
      }
    }
    return Promise.reject(err);
  },
);
