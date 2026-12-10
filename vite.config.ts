import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

const host = process.env.TAURI_DEV_HOST;

export default defineConfig({
  plugins: [react()],
  clearScreen: false,
  server: {
    port: 1420,
    strictPort: true,
    host: host || false,
    hmr: host
      ? {
          protocol: 'ws',
          host,
          port: 1421,
        }
      : undefined,
    watch: {
      ignored: ['**/src-tauri/**'],
    },
  },
  test: {
    environment: 'jsdom',
    // Exercise the real paragraph hover styles in jsdom.
    css: { include: [/MarkdownContent\.module\.css$/] },
    include: ['src/**/*.test.{ts,tsx}'],
    // Node 25+ ships a global localStorage (Web Storage) that, without
    // --localstorage-file, shadows jsdom's working one and silently drops writes.
    // Turn it off so tests see jsdom storage on every Node version, as CI (Node 22) does.
    poolOptions: {
      forks: { execArgv: ['--no-experimental-webstorage'] },
      threads: { execArgv: ['--no-experimental-webstorage'] },
    },
  },
});
