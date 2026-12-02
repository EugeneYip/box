import { defineConfig } from 'vite';
import { execSync } from 'node:child_process';

// The build's commit and date, written into every save (src/core/save/snapshot.js).
function buildStamp() {
  let commit = 'dev';
  try {
    commit = execSync('git rev-parse --short HEAD', { stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim() || 'dev';
  } catch {
    /* not a git checkout */
  }
  return { commit, date: new Date().toISOString().slice(0, 10) };
}

export default defineConfig({
  base: './',
  define: { __WS_BUILD__: JSON.stringify(buildStamp()) },
  server: { host: '127.0.0.1', port: Number(process.env.PORT) || 5173, strictPort: true },
  preview: { host: '127.0.0.1', port: Number(process.env.PORT) || 4173, strictPort: true },
  build: { target: 'es2022', chunkSizeWarningLimit: 4000 },
});
