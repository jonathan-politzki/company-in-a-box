import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

// In dev the dashboard runs on Vite's port and /api goes to the Pivot server.
// The Host header is left alone (localhost:5173), so it still matches the
// browser's Origin and the API's same-origin check passes.
const target = `http://127.0.0.1:${process.env.PORT || 4747}`;

export default defineConfig({
  plugins: [react()],
  server: {
    host: '127.0.0.1',
    port: 5173,
    proxy: {
      '/api': { target, changeOrigin: false, xfwd: false },
      '/p': { target, changeOrigin: false },
      '/r': { target, changeOrigin: false },
    },
  },
  build: { outDir: 'dist', emptyOutDir: true, sourcemap: false },
});
