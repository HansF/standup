import type { Plugin } from 'vite';
import { defineConfig } from 'vitest/config';
import react from '@vitejs/plugin-react';

const STALE_CLIENT_PURGE_SCRIPT = `
(async () => {
  try {
    if ('serviceWorker' in navigator) {
      const regs = await navigator.serviceWorker.getRegistrations();
      await Promise.all(regs.map((r) => r.unregister()));
    }
    if ('caches' in window) {
      const keys = await caches.keys();
      await Promise.all(keys.map((k) => caches.delete(k)));
    }
  } finally {
    if (!sessionStorage.getItem('standup:swPurged')) {
      sessionStorage.setItem('standup:swPurged', '1');
      window.location.reload();
    }
  }
})();
`;

const SELF_DESTRUCT_SW_SCRIPT = `
self.addEventListener('install', () => {
  self.skipWaiting();
});
self.addEventListener('activate', (event) => {
  event.waitUntil(
    (async () => {
      const keys = await caches.keys();
      await Promise.all(keys.map((k) => caches.delete(k)));
      await self.registration.unregister();
      const clients = await self.clients.matchAll({ type: 'window' });
      await Promise.all(clients.map((c) => c.navigate(c.url)));
    })()
  );
});
`;

function purgeStalePwaServiceWorker(): Plugin {
  return {
    name: 'purge-stale-pwa-sw',
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        const pathname = (req.url ?? '').split('?')[0];

        if (pathname.startsWith('/@vite-plugin-pwa/') || pathname === '/registerSW.js') {
          res.statusCode = 200;
          res.setHeader('Content-Type', 'application/javascript; charset=utf-8');
          res.setHeader('Cache-Control', 'no-store');
          res.end(STALE_CLIENT_PURGE_SCRIPT);
          return;
        }

        if (
          pathname === '/sw.js' ||
          pathname === '/dev-sw.js' ||
          pathname === '/service-worker.js'
        ) {
          res.statusCode = 200;
          res.setHeader('Content-Type', 'application/javascript; charset=utf-8');
          res.setHeader('Cache-Control', 'no-store');
          res.end(SELF_DESTRUCT_SW_SCRIPT);
          return;
        }

        next();
      });
    },
  };
}

export default defineConfig(({ command }) => ({
  base: command === 'build' ? './' : '/',
  plugins: [purgeStalePwaServiceWorker(), react()],
  build: {
    target: 'es2022',
    rollupOptions: {
      output: {
        manualChunks(id) {
          if (id.includes('/node_modules/react') || id.includes('/node_modules/scheduler')) {
            return 'vendor-react';
          }
          if (id.includes('/node_modules/yjs') || id.includes('/node_modules/y-indexeddb') || id.includes('/node_modules/lib0')) {
            return 'vendor-crdt';
          }
          if (id.includes('/node_modules/nostr-tools') || id.includes('/node_modules/@noble')) {
            return 'vendor-nostr';
          }
        },
      },
    },
  },
  test: {
    environment: 'jsdom',
  },
}));
