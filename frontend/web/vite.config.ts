import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import path from 'node:path';

// The new app is served under /app/* so it can run side-by-side with the
// existing public/index.html. server.js already falls through unmatched
// non-/api paths to the SPA shell, so nothing on the backend changes:
// during migration you point /app/* at this build's output.
export default defineConfig({
  base: '/app/',
  plugins: [react()],
  resolve: {
    alias: {
      '@': path.resolve(__dirname, './src'),
      '@app': path.resolve(__dirname, './src/app'),
      '@shared': path.resolve(__dirname, './src/shared'),
      '@features': path.resolve(__dirname, './src/features'),
    },
  },
  build: {
    outDir: 'dist',
    sourcemap: true,
    rollupOptions: {
      output: {
        // One chunk per feature. This is the whole point of the split:
        // users stop downloading 1.1 MB on first paint.
        manualChunks(id) {
          const m = id.match(/src\/features\/([^/]+)\//);
          if (m) return `feature-${m[1]}`;
          if (id.includes('node_modules')) return 'vendor';
          return undefined;
        },
      },
    },
  },
  server: {
    port: 5173,
    proxy: {
      // Dev only: forward API calls to the running monolith so the new app
      // talks to the real backend without any CORS or auth changes.
      '/api': {
        target: 'http://localhost:3000',
        changeOrigin: true,
      },
      '/uploads': {
        target: 'http://localhost:3000',
        changeOrigin: true,
      },
    },
  },
});
