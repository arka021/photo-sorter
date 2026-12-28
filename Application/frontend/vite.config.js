import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

// The React page. The build goes to dist/ (served by the Go server in backend/).
// In development, `npm run dev` proxies /api to the Go server on port 3000.
export default defineConfig({
  plugins: [react()],
  build: { outDir: 'dist', emptyOutDir: true },
  server: { port: 5173, proxy: { '/api': 'http://127.0.0.1:3000' } },
});
