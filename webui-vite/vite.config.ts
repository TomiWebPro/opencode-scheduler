import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'

// Dev-only proxy to the *existing* production backend (webui.py on 127.0.0.1:8788).
// This project never touches scheduler.py / scheduler.db directly.
export default defineConfig({
  plugins: [react()],
  server: {
    host: '127.0.0.1',
    port: 5174,
    // Exact tailnet hostname only (Tailscale Serve entry point); not `true`.
    allowedHosts: ['automation.tail7a6374.ts.net'],
    proxy: {
      // Read-only graph sidecar (graph-api.py) must win over the generic /api proxy.
      '^/api/(graph|timeline|models|configure|daemon(?:/workers)?|(?:projects(?:/(shutdown|enable|assign|create|archive))?|jobs/action)|loops/power)(?:\\?.*)?$': {
        target: 'http://127.0.0.1:8790',
        changeOrigin: true,
      },
      '/api': {
        target: 'http://127.0.0.1:8788',
        changeOrigin: true,
      },
    },
  },
  preview: {
    port: 5174,
    allowedHosts: ['automation.tail7a6374.ts.net'],
    proxy: {
      '^/api/(graph|timeline|models|configure|daemon(?:/workers)?|(?:projects(?:/(shutdown|enable|assign|create|archive))?|jobs/action)|loops/power)(?:\\?.*)?$': {
        target: 'http://127.0.0.1:8790',
        changeOrigin: true,
      },
      '/api': {
        target: 'http://127.0.0.1:8788',
        changeOrigin: true,
      },
    },
  },
})
