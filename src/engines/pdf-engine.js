// Engine for PDF, powered by pdf.js (Apache-2.0).
// A/B canvas crossfade for smooth page turns + adjacent-page prefetch + pinch zoom.

import * as pdfjs from 'pdfjs-dist'
// Vite: give the pdf.js worker a stable asset URL (also precached by the PWA build).
import workerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url'
import { tf } from '../i18n.js'
pdfjs.GlobalWorkerOptions.workerSrc = workerUrl

const clampPage = (n, total) => Math.min(Math.max(1, n | 0), total)
const clampScale = s => Math.min(4, Math.max(0.4, s))

export async function createPdfReader({ container, file, page = 1, theme, onPage, onCenterTap, onTurn }) {
  const data = await file.arrayBuffer()
  const doc = await pdfjs.getDocument({ data }).promise
  const total = doc.numPages

  // ---- DOM: scroll area with a two-canvas stage ----
  const scroll = document.createElement('div')
  scroll.className = 'pdf-scroll'
  const stage = document.createElement('div')
  stage.className = 'pdf-stage'
  scroll.append(stage)
  container.append(scroll)

  let current = clampPage(page, total)
  // the last page is the end of the book, as in the other engines
  const fractionNow = () => current >= total ? 1 : (current - 1) / total
  let scaleDelta = 1.0   // relative to fit-page
  let rendering = false
  let queued = null      // page number queued behind an in-flight render

  // two stacked canvases: swap them for a crossfade on every page turn
  const canvases = [makeCanvas(), makeCanvas()]
  let front = 0
  function makeCanvas() {
    const c = document.createElement('canvas')
    c.className = 'pdf-page back'
    stage.append(c)
    return c
  }
  function layout(width, height) { stage.style.width = `${width}px`; stage.style.height = `${height}px` }

  // ---- full-text search: extract per-page text with item geometry (cached).
  // Item rects are kept in PDF user space and converted to the live viewport
  // when a match's page is displayed, so highlights track zoom/resize.
  const textCache = new Map() // page -> { items, offsets, text }
  async function getPageText(pageNum) {
    if (textCache.has(pageNum)) return textCache.get(pageNum)
    const p = await doc.getPage(pageNum)
    const tc = await p.getTextContent()
    const items = []
    const offsets = []
    let text = ''
    for (const it of tc.items) {
      if (!it.str) continue
      offsets.push(text.length)
      text += it.str + ' '
      items.push({ str: it.str, e: it.transform[4], f: it.transform[5],
                   w: it.width, h: it.height })
    }
    const rec = { items, offsets, text }
    textCache.set(pageNum, rec)
    return rec
  }

  // rects (PDF space) covering the match, across item boundaries
  function matchRects(start, length, offsets, items) {
    const rects = []
    const end = start + length
    let idx = Math.max(0, offsets.findIndex(o => o > start) - 1)
    while (idx < items.length && offsets[idx] < end) {
      const it = items[idx]
      const itemStart = offsets[idx]
      if (itemStart + it.str.length <= start) { idx++; continue }
      const sFrac = Math.max(0, (start - itemStart) / it.str.length)
      const eFrac = Math.min(1, (end - itemStart) / it.str.length)
      if (eFrac > sFrac)
        rects.push({ x: it.e + it.w * sFrac, y: it.f, w: it.w * (eFrac - sFrac), h: it.h })
      idx++
    }
    return rects
  }

  /** Async generator, same shape as foliate's book search:
   *  yields {progress}, then {label, subitems:[{page, excerpt, rects}]} per
   *  page with matches. */
  async function* searchPdf(query) {
    clearSearchHits()
    const needle = query.toLowerCase()
    for (let pn = 1; pn <= total; pn++) {
      yield { progress: pn / total }
      const { text, offsets, items } = await getPageText(pn)
      const hay = text.toLowerCase()
      const subitems = []
      let i = hay.indexOf(needle)
      while (i !== -1) {
        subitems.push({
          page: pn,
          excerpt: {
            pre: text.slice(Math.max(0, i - 40), i),
            match: text.slice(i, i + needle.length),
            post: text.slice(i + needle.length, i + needle.length + 40),
          },
          rects: matchRects(i, needle.length, offsets, items),
        })
        i = hay.indexOf(needle, i + needle.length)
      }
      if (subitems.length) yield { label: tf('page_n', pn), subitems }
    }
  }

  function clearSearchHits() {
    for (const el of stage.querySelectorAll('.pdf-search-hit')) el.remove()
  }

  // draw the given match's rects on the currently displayed page
  async function showMatch(m) {
    clearSearchHits()
    if (m.page !== current || !m.rects?.length) return
    const p = await doc.getPage(m.page)
    const vp1 = p.getViewport({ scale: 1 })
    const availW = scroll.clientWidth - 24
    const availH = scroll.clientHeight - 40
    const fit = availW > 0 && availH > 0
      ? Math.min(availW / vp1.width, availH / vp1.height) : 1
    const vp = p.getViewport({ scale: fit * scaleDelta })
    // apply the viewport transform manually (pdf.js v6 dropped the
    // convertToViewportRectangle helper): [a,b,c,d,e,f] affine on (x, y)
    const t = vp.transform
    const conv = (x, y) => [t[0] * x + t[2] * y + t[4], t[1] * x + t[3] * y + t[5]]
    for (const r of m.rects) {
      let [x1, y1] = conv(r.x, r.y)
      let [x2, y2] = conv(r.x + r.w, r.y + r.h)
      if (x1 > x2) [x1, x2] = [x2, x1]
      if (y1 > y2) [y1, y2] = [y2, y1]
      const div = document.createElement('div')
      div.className = 'pdf-search-hit'
      Object.assign(div.style, {
        left: `${x1}px`, top: `${y1}px`,
        width: `${x2 - x1}px`, height: `${y2 - y1}px`,
      })
      stage.append(div)
    }
  }

  async function renderPageInto(canvas, pageNum, baseScale) {
    const p = await doc.getPage(pageNum)
    // Fit the ENTIRE page: both dimensions must fit the scroll viewport.
    // (Fit-width alone cut tall pages in half on desktop windows even though
    // the whole page fits when scaled to the available height.)
    const vp1 = p.getViewport({ scale: 1 })
    const availW = scroll.clientWidth - 24
    const availH = scroll.clientHeight - 40
    const fit = availW > 0 && availH > 0
      ? Math.min(availW / vp1.width, availH / vp1.height)
      : (Math.min(container.clientWidth, 900) - 24) / vp1.width // pre-layout fallback
    const scale = fit * baseScale
    const dpr = window.devicePixelRatio || 1
    const vp = p.getViewport({ scale })
    canvas.width = Math.floor(vp.width * dpr)
    canvas.height = Math.floor(vp.height * dpr)
    canvas.style.width = `${vp.width}px`
    canvas.style.height = `${vp.height}px`
    await p.render({
      canvasContext: canvas.getContext('2d'),
      viewport: vp,
      transform: dpr !== 1 ? [dpr, 0, 0, dpr, 0, 0] : null,
    }).promise
    return vp
  }

  const containerSize = () => `${container.clientWidth}x${container.clientHeight}`
  async function render(showPage = current) {
    if (rendering) { queued = showPage; return }
    rendering = true
    const size = containerSize()
    try {
      const back = 1 - front
      const vp = await renderPageInto(canvases[back], showPage, scaleDelta)
      // size the stage BEFORE revealing to avoid layout jumps
      layout(vp.width, vp.height)
      canvases[back].classList.replace('back', 'front')
      canvases[front].classList.replace('front', 'back')
      front = back
      current = showPage
      clearSearchHits() // matches refer to the previous page
      onPage?.({
        page: current, total, fraction: fractionNow(),
        label: `${current} / ${total}`,
      })
    } finally {
      rendering = false
      // always drain the queue; re-render only if the page actually differs
      // (a stale `queued === current` used to linger and hijack the NEXT
      // render, e.g. jumping to a search result then snapping back)
      if (queued != null) {
        const q = queued
        queued = null
        if (q !== current) return void render(q).catch(() => {})
      }
      // the page area changed meanwhile (window resized): fit it again
      if (size !== containerSize()) render().catch(() => {})
    }
  }

  // prefetch the next page in the background so turns feel instant
  const prefetch = () => {
    requestIdleCallback?.(() => {
      const back = 1 - front
      if (!canvases[back].width) renderPageInto(canvases[back], Math.min(current + 1, total), scaleDelta)
        .catch(() => {})
    }, { timeout: 800 })
  }

  // (never queue behind a render in progress: that would undo its page turn)
  const ro = new ResizeObserver(() => { if (!rendering) render().catch(() => {}) })
  ro.observe(container)

  // ---- taps (canvas is in the main document) + pinch zoom ----
  let sx = 0, sy = 0, st = 0, id = -1
  const pointers = new Map()
  let pinchStart = null
  scroll.addEventListener('pointerdown', e => {
    pointers.set(e.pointerId, { x: e.clientX, y: e.clientY })
    if (pointers.size === 2) {
      const [a, b] = [...pointers.values()]
      pinchStart = { dist: Math.hypot(a.x - b.x, a.y - b.y), scale: scaleDelta }
      return
    }
    sx = e.clientX; sy = e.clientY; st = Date.now(); id = e.pointerId
  })
  scroll.addEventListener('pointermove', e => {
    if (!pointers.has(e.pointerId)) return
    pointers.set(e.pointerId, { x: e.clientX, y: e.clientY })
    if (pinchStart && pointers.size === 2) {
      const [a, b] = [...pointers.values()]
      const dist = Math.hypot(a.x - b.x, a.y - b.y)
      const live = clampScale(pinchStart.scale * dist / pinchStart.dist)
      canvases[front].style.transform = `scale(${live / scaleDelta})`
    }
  })
  scroll.addEventListener('pointerup', e => {
    pointers.delete(e.pointerId)
    if (pinchStart) {
      if (pointers.size < 2) {
        // finish the pinch: adopt the live scale shown during the gesture
        const m = /scale\(([\d.]+)\)/.exec(canvases[front].style.transform)
        const liveRatio = m ? parseFloat(m[1]) : 1
        canvases[front].style.transform = ''
        scaleDelta = clampScale(scaleDelta * liveRatio)
        pinchStart = null
        render().catch(() => {})
      }
      return
    }
    if (e.pointerId !== id) return
    id = -1
    if (Date.now() - st > 300) return
    if (Math.hypot(e.clientX - sx, e.clientY - sy) > 12) return
    const r = scroll.getBoundingClientRect()
    const x = e.clientX - r.left
    if (x < r.width * 0.25) { onTurn?.(); turn(-1) }
    else if (x > r.width * 0.75) { onTurn?.(); turn(1) }
    else onCenterTap?.()
  })
  scroll.addEventListener('pointercancel', e => {
    pointers.delete(e.pointerId)
    if (pinchStart && pointers.size < 2) {
      canvases[front].style.transform = ''
      pinchStart = null
    }
  })

  // ---- mouse wheel: turn pages (pan natively when zoomed in instead) ----
  let wheelAccum = 0, wheelLock = 0, wheelDir = 0
  scroll.addEventListener('wheel', e => {
    if (e.ctrlKey) return                         // browser ctrl/pinch zoom
    if (Math.abs(e.deltaX) > Math.abs(e.deltaY)) return // horizontal: ignore
    if (scroll.scrollHeight > scroll.clientHeight + 4) return // zoomed: pan
    e.preventDefault()
    const now = performance.now()
    if (now < wheelLock) {
      // swallow same-direction momentum; honor an immediate reversal
      if ((e.deltaY > 0 ? 1 : -1) === wheelDir) return
      wheelAccum = 0
    }
    wheelAccum += e.deltaY
    if (Math.abs(wheelAccum) < 50) return
    wheelDir = wheelAccum > 0 ? 1 : -1
    onTurn?.()
    turn(wheelDir)
    wheelAccum = 0
    wheelLock = now + 250
  }, { passive: false })

  const turn = dir => {
    const target = clampPage(current + dir, total)
    if (target === current) return
    render(target).catch(() => {})
    prefetch()
  }

  // ---- outline (TOC) ----
  async function getTOC() {
    try {
      const outline = await doc.getOutline()
      if (!outline) return []
      const items = []
      const walk = async (list, depth) => {
        for (const it of list) {
          let pageNum = null
          try {
            const dest = typeof it.dest === 'string' ? await doc.getDestination(it.dest) : it.dest
            if (Array.isArray(dest)) pageNum = (await doc.getPageIndex(dest[0])) + 1
          } catch { /* unresolvable dest */ }
          items.push({ label: it.title, page: pageNum, depth })
          if (it.items?.length) await walk(it.items, depth + 1)
        }
      }
      await walk(outline, 0)
      return items
    } catch { return [] }
  }

  // jump to a match's page and highlight it on the rendered canvas
  async function selectMatchImpl(m) {
    if (m?.page != null && m.page !== current) await render(m.page).catch(() => {})
    await showMatch(m)
  }

  await render()
  prefetch()

  return {
    engineKind: 'pdf',
    metadata: { title: doc?._pdfInfo?.Title || null, author: null },
    async getCover() { return null },
    getTOC,
    // ---- full-text search (same contract as the foliate engine) ----
    search: query => searchPdf(query),
    clearSearch: clearSearchHits,
    selectMatch: selectMatchImpl,
    prev: () => turn(-1),
    next: () => turn(1),
    setPage: n => render(clampPage(n, total)).catch(() => {}),
    goTo: n => render(clampPage(n | 0 || 1, total)).catch(() => {}),
    getPages: () => ({ page: current, total }),
    goToPage: n => render(clampPage(n, total)).catch(() => {}),
    goToFraction: f => render(clampPage(Math.round(f * total) + 1, total)).catch(() => {}),
    getLocation: () => ({ page: current, fraction: fractionNow() }),
    setTheme: t => { scroll.style.background = t.bg }, // page canvas stays paper-white
    adjustFont: delta => { scaleDelta = clampScale(scaleDelta * (delta > 0 ? 1.2 : 1 / 1.2)); render().catch(() => {}) },
    fontScale: () => scaleDelta,
    destroy: () => { ro.disconnect(); doc.destroy(); scroll.remove() },
  }
}
