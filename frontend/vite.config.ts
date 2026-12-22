import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'

/**
 * Build id, stamped into the service-worker registration URL.
 *
 * The worker caches the app bundle and is only replaced when `sw.js` itself
 * changes. Without a per-build identity every deploy left the previous
 * `index-<hash>.js` in Cache Storage forever — one of the reasons a phone
 * ended up with ~120 MB of site data. `?v=<build>` gives each build its own
 * shell cache name, so the worker's `activate` handler can delete the older
 * ones.
 */
const buildId = String(Date.now().toString(36) + Math.random().toString(36).slice(2, 8))

// https://vite.dev/config/
export default defineConfig({
  plugins: [react()],
  define: {
    __APP_BUILD__: JSON.stringify(buildId),
  },
  server: {
    port: 5173,
    proxy: {
      '/api': {
        target: 'http://localhost:8082',
        changeOrigin: true,
        ws: true,
      },
    },
  },
  preview: {
    port: 4173,
    proxy: {
      '/api': {
        target: 'http://localhost:8082',
        changeOrigin: true,
        ws: true,
      },
    },
  },
  build: {
    outDir: 'dist',
    assetsDir: 'assets',
  },
})
