import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'

// The HEMS server (server/) listens on 8080 by default. Override with
// HEMS_URL=http://host:port when the server runs elsewhere.
const target = process.env.HEMS_URL ?? 'http://localhost:8080'

export default defineConfig({
  plugins: [react()],
  server: {
    proxy: {
      '/api': target,
      '/controller': target,
      '/mcp': target,
      '/ws': {
        target: target.replace(/^http/, 'ws'),
        ws: true,
      },
    },
  },
  build: {
    outDir: 'dist',
    emptyOutDir: true,
  },
})
