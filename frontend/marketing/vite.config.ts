import { defineConfig } from 'vite';
import { resolve } from 'node:path';

// Plain multi-page static build — no framework. These pages are hand-written
// HTML today and there is no reason to put React in front of four static
// documents; Vite is here for asset hashing, minification and a dev server.
//
// Each page is its own entry so they emit as separate documents rather than
// one SPA. Add an entry here when a page is added to src/pages/.
export default defineConfig({
  root: resolve(__dirname, 'src'),
  publicDir: resolve(__dirname, 'src/assets'),
  build: {
    outDir: resolve(__dirname, 'dist'),
    emptyOutDir: true,
    rollupOptions: {
      input: {
        // NOTE: these files do not exist yet — see README.md. The build will
        // fail until the cutover moves them in, which is the intended signal
        // that this app is a scaffold, not a working duplicate.
        landing: resolve(__dirname, 'src/pages/landing.html'),
        programs: resolve(__dirname, 'src/pages/programs.html'),
        contact: resolve(__dirname, 'src/pages/contact.html'),
        referral: resolve(__dirname, 'src/pages/referral.html'),
      },
    },
  },
  server: {
    port: 5174,
    proxy: {
      // contact.html posts to /api/enquiry. Dev only.
      '/api': { target: 'http://localhost:3000', changeOrigin: true },
    },
  },
});
