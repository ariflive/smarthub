import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'

export default defineConfig({
  plugins: [react(), tailwindcss()],
  cacheDir: join(tmpdir(), 'smarthub-sandbox-vite-cache'),
  server: {
    host: '127.0.0.1',
    port: 5176,
    strictPort: true,
    proxy: { '/api': { target: 'http://127.0.0.1:4312', changeOrigin: true } },
  },
  preview: { host: '127.0.0.1' },
  build: { outDir: 'dist/client' },
})
