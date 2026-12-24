import { execSync } from 'node:child_process'
import { defineConfig } from 'vite'
import { VitePWA } from 'vite-plugin-pwa'

// date and id of the last commit, shown in the app
let version = 'dev'
try {
  version = execSync('git show -s --abbrev=7 --format="%cs · %h"', { encoding: 'utf8' }).trim()
} catch { /* built outside a git checkout */ }

export default defineConfig({
  define: { __APP_VERSION__: JSON.stringify(version) },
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
        // Android/desktop share sheet: Files → long-press a book → Share →
        // Everyread. The SW (public/sw-share.js) catches the POST.
        share_target: {
          action: '/everyread/share-target/',
          method: 'POST',
          enctype: 'multipart/form-data',
          params: {
            files: [{
              name: 'books',
              accept: [
                'application/epub+zip', 'application/pdf',
                'application/x-mobipocket-ebook', 'application/vnd.comicbook+zip',
                'text/plain', 'text/markdown',
              ],
            }],
          },
        },
        // Desktop (Chrome/Edge/ChromeOS): double-clicking a book file offers
        // Everyread; the app consumes the launch via window.launchQueue.
        file_handlers: [{
          action: '/everyread/',
          accept: {
            'application/epub+zip': ['.epub'],
            'application/pdf': ['.pdf'],
            'application/x-mobipocket-ebook': ['.mobi', '.azw3'],
            'application/x-fictionbook+xml': ['.fb2'],
            'application/vnd.comicbook+zip': ['.cbz'],
            'text/plain': ['.txt'],
            'text/markdown': ['.md'],
          },
          launch_type: 'single-client',
        }],
      },
      workbox: {
        // precache everything, including the pdf.js worker (.mjs) and foliate chunks
        globPatterns: ['**/*.{js,css,html,svg,png,woff2,mjs,wasm}'],
        navigateFallback: 'index.html',
        maximumFileSizeToCacheInBytes: 6 * 1024 * 1024,
        // share-target POST handler (coexists with the workbox router —
        // it only matches non-navigation POSTs)
        importScripts: ['/everyread/sw-share.js'],
        // new builds take over after a single reload instead of lingering
        // until every tab closes (prevents the stale-SW "app is broken" state)
        skipWaiting: true,
        clientsClaim: true,
      },
    }),
  ],
  build: { target: 'es2022' },
})
