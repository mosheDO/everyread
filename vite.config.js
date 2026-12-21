import { defineConfig } from 'vite'
import { VitePWA } from 'vite-plugin-pwa'

export default defineConfig({
  // GitHub Pages serves the app under /everyread/ — all assets, the
  // manifest and the service worker must resolve beneath that prefix
  base: '/everyread/',
  plugins: [
    VitePWA({
      registerType: 'autoUpdate',
      includeAssets: ['icons/*.png'],
      manifest: {
        name: 'Everyread',
        short_name: 'Everyread',
        description: 'Offline-first web reader for every device — EPUB, PDF, MOBI, FB2, CBZ, TXT',
        // relative paths so the app works under any deploy prefix
        start_url: 'index.html',
        scope: './',
        display: 'standalone',
        background_color: '#14171e',
        theme_color: '#1e2433',
        icons: [
          { src: 'icons/icon-192.png', sizes: '192x192', type: 'image/png' },
          { src: 'icons/icon-512.png', sizes: '512x512', type: 'image/png' },
          { src: 'icons/maskable-512.png', sizes: '512x512', type: 'image/png', purpose: 'maskable' },
        ],
      },
      workbox: {
        // precache everything, including the pdf.js worker (.mjs) and foliate chunks
        globPatterns: ['**/*.{js,css,html,svg,png,woff2,mjs,wasm}'],
        navigateFallback: 'index.html',
        maximumFileSizeToCacheInBytes: 6 * 1024 * 1024,
        // new builds take over after a single reload instead of lingering
        // until every tab closes (prevents the stale-SW "app is broken" state)
        skipWaiting: true,
        clientsClaim: true,
      },
    }),
  ],
  build: { target: 'es2022' },
})
