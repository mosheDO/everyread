// Engine for PDF, powered by pdf.js (Apache-2.0).

import * as pdfjs from 'pdfjs-dist'
// Vite: give the pdf.js worker a stable asset URL (also precached by the PWA build).
import workerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url'
pdfjs.GlobalWorkerOptions.workerSrc = workerUrl

const clampPage = (n, total) => Math.min(Math.max(1, n | 0), total)

export async function createPdfReader({ container, file, page = 1, theme, onPage }) {
  const data = await file.arrayBuffer()
  const doc = await pdfjs.getDocument({ data }).promise
  const total = doc.numPages

  const scroll = document.createElement('div')
  scroll.className = 'pdf-scroll'
  const canvas = document.createElement('canvas')
  canvas.className = 'pdf-page'
  scroll.append(canvas)
  container.append(scroll)

  let current = clampPage(page, total)
  let scaleDelta = 1.0 // >1 zoom in, <1 out, relative to fit-width

  async function render() {
    const p = await doc.getPage(current)
    const base = (Math.min(container.clientWidth, scroll.clientWidth) - 32) / p.getViewport({ scale: 1 }).width
    const scale = base * scaleDelta
    const dpr = window.devicePixelRatio || 1
    const vp = p.getViewport({ scale })
    canvas.width = Math.floor(vp.width * dpr)
    canvas.height = Math.floor(vp.height * dpr)
    canvas.style.width = `${vp.width}px`
    canvas.style.height = `${vp.height}px`
    const ctx = canvas.getContext('2d')
    await p.render({
      canvasContext: ctx,
      viewport: vp,
      transform: dpr !== 1 ? [dpr, 0, 0, dpr, 0, 0] : null,
    }).promise
    onPage?.({ page: current, total, fraction: (current - 1) / total, label: `${current} / ${total}` })
  }

  // keyboard + tap-zone nav scroll into view
  const resize = () => render().catch(() => {})
  const ro = new ResizeObserver(() => resize())
  ro.observe(container)

  await render()

  return {
    metadata: { title: doc?._pdfInfo?.Title || null, author: null },
    async getCover() { return null },
    prev: () => { if (current > 1) { current--; render().catch(() => {}) } },
    next: () => { if (current < total) { current++; render().catch(() => {}) } },
    setPage: n => { current = clampPage(n, total); render().catch(() => {}) },
    goToFraction: f => { current = clampPage(Math.round(f * total) + 1, total); render().catch(() => {}) },
    setTheme: t => { scroll.style.background = t.bg }, // page canvas stays paper-white
    zoomIn: () => { scaleDelta = Math.min(4, scaleDelta * 1.2); render().catch(() => {}) },
    zoomOut: () => { scaleDelta = Math.max(0.4, scaleDelta / 1.2); render().catch(() => {}) },
    destroy: () => { ro.disconnect(); doc.destroy(); scroll.remove() },
  }
}
