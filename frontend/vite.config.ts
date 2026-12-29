import { defineConfig, loadEnv } from 'vite';
import react from '@vitejs/plugin-react';
import path from 'node:path';

export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, process.cwd(), '');
  // Local multi-tenant dev: set VITE_DEV_TENANT=<slug> in frontend/.env.local so
  // the API proxy presents Host "<slug>.localhost" to the backend, which resolves
  // the tenant from that subdomain. Without it the backend sees Host "localhost"
  // and rejects with tenant_not_resolved. Unset → normal single-host behaviour.
  const devTenant = (env.VITE_DEV_TENANT || '').trim();

  return {
  plugins: [react()],
  resolve: {
    alias: { '@': path.resolve(__dirname, 'src') },
  },
  server: {
    port: 5173,
    proxy: {
      '/api': {
        target: 'http://localhost:3001',
        changeOrigin: !devTenant,
        ws: true,
        ...(devTenant
          ? {
              configure: (proxy) => {
                // Force the tenant subdomain as Host so the backend resolves it —
                // on BOTH the HTTP request AND the WebSocket upgrade. The WS
                // handshake uses a separate event (`proxyReqWs`); without it
                // /api/realtime reaches the backend as Host "localhost", the
                // gateway rejects it as unknown_tenant, the socket never joins the
                // tenant room, and no live column ticks arrive (HTTP still works,
                // so the page only updates on manual refresh).
                const forceHost = (proxyReq: { setHeader(name: string, value: string): void }) => {
                  // Backend has `trust proxy` on, so it reads X-Forwarded-Host
                  // when present; set both to be safe.
                  proxyReq.setHeader('host', `${devTenant}.localhost`);
                  proxyReq.setHeader('x-forwarded-host', `${devTenant}.localhost`);
                };
                proxy.on('proxyReq', forceHost);
                proxy.on('proxyReqWs', forceHost);
              },
            }
          : {}),
      },
    },
  },
  build: {
    outDir: 'dist',
    sourcemap: false,
    minify: 'terser',
    terserOptions: {
      compress: { drop_console: true, drop_debugger: true },
      mangle: true,
    },
    rollupOptions: {
      output: {
        manualChunks: {
          react: ['react', 'react-dom', 'react-router-dom'],
          radix: [
            '@radix-ui/themes',
            '@radix-ui/react-dialog',
            '@radix-ui/react-dropdown-menu',
          ],
          recharts: ['recharts'],
        },
      },
    },
  },
  };
});
