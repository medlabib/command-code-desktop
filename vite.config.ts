import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import path from 'node:path';

// Renderer build: dist/ is served by the existing Node server (server.js
// serveStatic prefers dist/, falls back to legacy public/).
export default defineConfig({
  plugins: [react()],
  root: path.resolve(__dirname, 'renderer'),
  base: './',
  build: {
    outDir: path.resolve(__dirname, 'dist'),
    emptyOutDir: true,
    // No sourcemaps in shipped builds: dist/ is served directly by the Node
    // server (and packaged — builder excludes maps, but the web path would
    // otherwise serve full TS sources + get year-long immutable caching).
    sourcemap: false,
  },
  server: {
    port: 5174,
    proxy: {
      '/api': 'http://127.0.0.1:5173',
    },
  },
  preview: {
    port: 4173,
    // Without this, `vite preview` serves the UI but every /api call 404s
    // against the preview origin — the preview looked alive but was dead.
    proxy: {
      '/api': 'http://127.0.0.1:5173',
    },
  },
});
