import path from 'node:path';
import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import { defineConfig, type Plugin } from 'vite';

const source = path.resolve(import.meta.dirname, './src');

// Sonner injects its stylesheet at runtime, which the Content-Security-Policy blocks.
// index.css imports the same file at build time instead.
const sonnerWithoutInjectedStyles: Plugin = {
  name: 'sonner-without-injected-styles',
  enforce: 'pre',
  transform(code, id) {
    if (!/sonner[\\/]dist[\\/]index\.mjs/.test(id)) return;
    const next = code.replace(/^__insertCSS\(".*"\);?$/m, '');
    if (next === code) this.error('Sonner no longer injects styles the expected way; review this plugin.');
    return { code: next, map: null };
  },
};

const gateway = 'http://127.0.0.1:8080';

export default defineConfig({
  plugins: [sonnerWithoutInjectedStyles, react(), tailwindcss()],
  resolve: { alias: { '@': source, 'react-style-singleton': path.join(source, 'lib/style-singleton.ts') } },
  optimizeDeps: { exclude: ['sonner'] },
  build: { outDir: '../public', emptyOutDir: true, assetsInlineLimit: 0, chunkSizeWarningLimit: 700 },
  server: { proxy: { '/api': gateway, '/auth': gateway, '/setup': gateway } },
});
