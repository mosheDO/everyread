// Engine for PDF, powered by pdf.js (Apache-2.0).
// Canvas crossfade for smooth page turns + adjacent-page prefetch + pinch zoom.

import * as pdfjs from 'pdfjs-dist'
// Vite: give the pdf.js worker a stable asset URL (also precached by the PWA build).
import workerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url'
import { tf } from '../i18n.js'
import { pdfTitle, textOf } from '../names.js'
pdfjs.GlobalWorkerOptions.workerSrc = workerUrl

const COVER_WIDTH = 400, COVER_MAX_HEIGHT = 1200

/** What the library shows of a PDF: { title, author, cover }, each null when
 *  there is none. Throws when the file can't be opened (damaged, or it needs
 *  a password). */
export async function readPdfInfo(file) {
  const loading = pdfjs.getDocument({ data: await file.arrayBuffer() })
  try {
    const doc = await loading.promise
    const { info } = await doc.getMetadata().catch(() => ({}))
    const cover = await drawCover(doc).catch(e => {
      console.warn('everyread: could not draw a PDF cover', e)
      return null
    })
    return { title: pdfTitle(info?.Title), author: textOf(info?.Author).trim() || null, cover }
  } finally {
    await loading.destroy() // its worker too
  }
}

async function drawCover(doc) {
  const page = await doc.getPage(1)
  const { width, height } = page.getViewport({ scale: 1 })
  const viewport = page.getViewport({ scale: Math.min(COVER_WIDTH / width, COVER_MAX_HEIGHT / height) })
  const canvas = document.createElement('canvas')
  canvas.width = Math.max(1, Math.floor(viewport.width))
  canvas.height = Math.max(1, Math.floor(viewport.height))
  try {
    await page.render({ canvasContext: canvas.getContext('2d'), viewport }).promise
    return await new Promise(done => canvas.toBlob(done, 'image/jpeg', 0.85))
  } finally {
    canvas.width = canvas.height = 0 // iOS frees canvas memory late
  }
}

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

  let current = clampPage(page, total) // the page shown
  let wanted = current   // the page asked for last; turns count from here
  let direction = 1      // of the last turn: the next page to prepare
  // the last page is the end of the book, as in the other engines
  const fractionNow = () => current >= total ? 1 : (current - 1) / total
  let scaleDelta = 1.0   // relative to fit-page
  let closed = false

  // Three stacked canvases: the page shown, the one fading out after a turn,
  // and a spare. Only the spare is ever drawn on.
  let [front, fading, spare] = [makeCanvas(), makeCanvas(), makeCanvas()]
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
    if (m.page !== current) return // turned meanwhile
    const vp = fitViewport(p)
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

  function fitViewport(p) {
    // Fit the ENTIRE page: both dimensions must fit the scroll viewport.
    // (Fit-width alone cut tall pages in half on desktop windows even though
    // the whole page fits when scaled to the available height.)
    const vp1 = p.getViewport({ scale: 1 })
    const availW = scroll.clientWidth - 24
    const availH = scroll.clientHeight - 40
    const fit = availW > 0 && availH > 0
      ? Math.min(availW / vp1.width, availH / vp1.height)
      : (Math.min(container.clientWidth, 900) - 24) / vp1.width // pre-layout fallback
    return p.getViewport({ scale: fit * scaleDelta })
  }

  // ---- drawing: one job at a time, always on the spare canvas ----
  let job = null       // being drawn, or drawn and waiting for its turn
  let shownKey = null  // what the front canvas shows
  // everything a drawing depends on: with the same key it can be used as it is
  const keyOf = n =>
    [n, scaleDelta, container.clientWidth, container.clientHeight, window.devicePixelRatio || 1].join()

  function draw(pageNum) {
    const j = { key: keyOf(pageNum), page: pageNum, canvas: spare, vp: null, task: null,
                done: false, cancelled: false }
    j.finished = (async () => {
      const p = await doc.getPage(pageNum)
      if (j.cancelled) return
      const vp = j.vp = fitViewport(p)
      const dpr = window.devicePixelRatio || 1
      const { canvas } = j
      canvas.width = Math.floor(vp.width * dpr)
      canvas.height = Math.floor(vp.height * dpr)
      canvas.style.width = `${vp.width}px`
      canvas.style.height = `${vp.height}px`
      j.task = p.render({
        canvasContext: canvas.getContext('2d'),
        viewport: vp,
        transform: dpr !== 1 ? [dpr, 0, 0, dpr, 0, 0] : null,
      })
      await j.task.promise
      j.done = true
    })()
    // a failed preparation is forgotten: the turn itself tries again
    j.finished.catch(() => { if (job === j) job = null })
    return j
  }

  // pdf.js refuses a canvas that is still being drawn on: wait until it is free
  async function dropJob() {
    const j = job
    job = null
    if (!j || j.done) return
    j.cancelled = true
    j.task?.cancel()
    await j.finished.catch(() => {}) // RenderingCancelledException
  }

  function reveal(j) {
    job = null
    // size the stage BEFORE revealing to avoid layout jumps
    layout(j.vp.width, j.vp.height)
    j.canvas.classList.replace('back', 'front')
    front.classList.replace('front', 'back')
    ;[front, fading, spare] = [j.canvas, front, fading]
    current = j.page
    shownKey = j.key
    clearSearchHits() // matches refer to the previous page
    onPage?.({
      page: current, total, fraction: fractionNow(),
      label: `${current} / ${total}`,
    })
  }

  // Draw until the wanted page is shown at the present zoom and size. Requests
  // made meanwhile only change what is wanted; a page being drawn is still
  // shown, so that holding a key down shows pages go by.
  let running = false, run = null
  function render() {
    if (!running) run = renderWanted()
    return run
  }
  async function renderWanted() {
    running = true
    clearTimeout(idleTimer)
    try {
      while (!closed && shownKey !== keyOf(wanted)) {
        const target = wanted
        if (job?.key !== keyOf(target)) {
          if (job) { await dropJob(); continue }
          job = draw(target)
        }
        const j = job
        // (no await for a prepared page: it is shown at once)
        if (!j.done) {
          try { await j.finished } catch (e) {
            if (closed) return
            if (wanted !== target) continue
            wanted = current
            throw e
          }
          if (closed) return
        }
        reveal(j)
      }
    } finally {
      running = false
      if (!closed) idleTimer = setTimeout(whenIdle, 250)
    }
  }
  const redraw = () => render().catch(e => console.error('everyread: could not draw the PDF page', e))
  const show = n => { wanted = clampPage(n, total); return redraw() }

  // after the crossfade: free the old page, and prepare the next one so that
  // the turn to it is instant (not when zoomed in: canvases get too big)
  let idleTimer = 0
  function whenIdle() {
    for (const c of [fading, spare]) {
      if (c === job?.canvas) continue
      c.width = c.height = 0
      c.style.width = c.style.height = '0'
    }
    const idle = window.requestIdleCallback ?? (f => setTimeout(f))
    idle(() => {
      const next = clampPage(current + direction, total)
      if (closed || running || job || next === current || scaleDelta > 1) return
      job = draw(next)
    }, { timeout: 800 })
  }

  const ro = new ResizeObserver(redraw)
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
      front.style.transform = `scale(${live / scaleDelta})`
    }
  })
  scroll.addEventListener('pointerup', e => {
    pointers.delete(e.pointerId)
    if (pinchStart) {
      if (pointers.size < 2) {
        // finish the pinch: adopt the live scale shown during the gesture
        const m = /scale\(([\d.]+)\)/.exec(front.style.transform)
        const liveRatio = m ? parseFloat(m[1]) : 1
        front.style.transform = ''
        scaleDelta = clampScale(scaleDelta * liveRatio)
        pinchStart = null
        redraw()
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
      front.style.transform = ''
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
    const target = clampPage(wanted + dir, total)
    if (target === wanted) return
    direction = dir
    show(target)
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
    if (m?.page != null) await show(m.page)
    await showMatch(m)
  }

  await render()

  return {
    engineKind: 'pdf',
    getTOC,
    // ---- full-text search (same contract as the foliate engine) ----
    search: query => searchPdf(query),
    clearSearch: clearSearchHits,
    selectMatch: selectMatchImpl,
    prev: () => turn(-1),
    next: () => turn(1),
    setPage: show,
    goTo: show,
    getPages: () => ({ page: current, total }),
    goToPage: show,
    goToFraction: f => show(Math.round(f * total) + 1),
    getLocation: () => ({ page: current, fraction: fractionNow() }),
    setTheme: t => { scroll.style.background = t.bg }, // page canvas stays paper-white
    adjustFont: delta => { scaleDelta = clampScale(scaleDelta * (delta > 0 ? 1.2 : 1 / 1.2)); redraw() },
    fontScale: () => scaleDelta,
    destroy: () => { closed = true; clearTimeout(idleTimer); dropJob(); ro.disconnect(); doc.destroy(); scroll.remove() },
  }
}
