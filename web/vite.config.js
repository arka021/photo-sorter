import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

// React source lives in client/, the build goes to client/dist (served by server.js).
// In development, `npm run dev:client` proxies /api to the Express server on port 3000.
export default defineConfig({
  root: 'client',
  plugins: [react()],
  build: { outDir: 'dist', emptyOutDir: true },
  server: { port: 5173, proxy: { '/api': 'http://127.0.0.1:3000' } },
});
