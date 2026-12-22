// Engine for reflowable formats: EPUB 2/3, MOBI, AZW3/KF8, FB2, CBZ.
// Powered by foliate-js (MIT) — <foliate-view> custom element.

import { makeBook } from '../vendor/foliate-js/view.js'
import '../vendor/foliate-js/view.js' // registers <foliate-view>
import { Overlayer } from '../vendor/foliate-js/overlayer.js'
import { FootnoteHandler } from '../vendor/foliate-js/footnotes.js'
import { tf } from '../i18n.js'

const DEFAULT_LINE_HEIGHT = 1.55

/**
 * Open a book file in a container.
 * Returns an engine handle:
 *   { metadata, getTOC, prev, next, goLeft, goRight, isRTL, goTo, goToFraction, setTheme, adjustFont, setTypography,
 *     search, selectMatch, clearSearch, addAnnotation, deleteAnnotation,
 *     getLocation, initTTS, getTTS, destroy, engineKind: 'foliate' }
 * Callbacks: onRelocate, onCenterTap, onKeydown (keys pressed in the book),
 *    onSelection (text selected / cleared),
 *   onAnnotationClick (existing highlight tapped), onOverlayReady (section
 *   doc ready — main re-draws persisted annotations).
 */
export async function createFoliateReader({
  container, file, locator, theme, fontScale = 1, font = null, lineHeight = null, pageNumberMode = 'book',
  onRelocate, onCenterTap, onSelection, onAnnotationClick, onOverlayReady,
  onFootnotePrepare, onFootnote, onKeydown,
}) {
  const book = await makeBook(file)
  // single page on every screen size: pre-paginated books (CBZ, fixed-layout
  // EPUBs) must not pair pages into spreads on wide screens. Reflowable
  // formats ignore this property (their column count is set below).
  book.rendition = { ...book.rendition, spread: 'none' }
  const view = document.createElement('foliate-view')
  container.append(view)

  // comfortable typography: real page margins on phones and desktop
  view.renderer?.setAttribute?.('flow', 'paginated')
  const setAttrs = () => {
    const r = view.renderer
    if (!r) return
    r.setAttribute('flow', 'paginated')
    // NOTE: foliate's paginator requires TYPED values — `gap` is a percentage
    // (its code does parseFloat(gap)/100), `margin`/`max-inline-size` are
    // lengths. Unitless values poison the grid's calc() tracks: the empty
    // header/footer rows balloon and the text row collapses to ~half height
    // ("page cut off top and bottom" on desktop).
    r.setAttribute('gap', '7%')             // % — spacing around the page
    r.setAttribute('margin', '20px')       // px page margin (top/bottom rows)
    r.setAttribute('max-inline-size', '640px') // px — readable line length
    r.setAttribute('max-block-size', '4000px') // px — fill the height of any screen
    r.setAttribute('max-column-count', '1')  // ONE page: big screens and phones alike
    // slide between pages, unless the reader asked for less motion
    r.toggleAttribute('animated', !matchMedia('(prefers-reduced-motion: reduce)').matches)
  }

  // ---- page turns: the paginator silently DROPS a turn requested while
  // another is in progress, so quick taps used to get lost. Queue them (a few
  // at most, so a held-down key doesn't keep turning after release).
  const MAX_QUEUED_TURNS = 3
  let queuedTurns = 0
  let turnChain = Promise.resolve()
  const turn = dir => {
    if (queuedTurns > MAX_QUEUED_TURNS) return turnChain
    queuedTurns++
    turnChain = turnChain.then(async () => {
      // a swipe or wheel turn may hold the paginator's lock
      for (let i = 0; i < 40 && view.renderer?.locked; i++)
        await new Promise(r => setTimeout(r, 25))
      await (dir > 0 ? view.next() : view.prev())
    }).catch(() => {}).finally(() => { queuedTurns-- })
    return turnChain
  }

  // Right-to-left books (Hebrew, Arabic, manga) advance toward the LEFT.
  // Many Hebrew EPUBs declare no page direction: use their text's direction.
  let contentRTL = false
  const isRTL = () => book.dir === 'rtl' || (book.dir !== 'ltr' && contentRTL)
  const turnToward = side => turn((side === 'right') !== isRTL() ? 1 : -1)

  // brief glow on the tapped edge: confirms the tap was received
  const flashEdge = side => {
    const el = document.createElement('div')
    el.className = `tap-flash ${side}`
    el.addEventListener('animationend', () => el.remove())
    container.append(el)
  }

  // ---- tap-to-turn (foliate renders sections in iframes, so taps must be
  // captured per section document; swipes are left to the paginator) ----
  // NOTE: each section is laid out as a horizontal COLUMN STRIP — the iframe
  // can be thousands of px wide and slides as pages turn, so the doc's own
  // clientX says nothing about where on the screen the finger is. Map it
  // through the iframe's current rect (scaled in fixed-layout books).
  const TAP_SLOP = 12 // px — keep in sync with paginator.js #onTouchEnd
  const TAP_MS = 500  // a longer press is a text selection
  const visualX = (doc, e) => {
    const frame = doc.defaultView.frameElement
    const fr = frame.getBoundingClientRect()
    const scale = frame.offsetWidth ? fr.width / frame.offsetWidth : 1
    return fr.left + e.clientX * scale - view.getBoundingClientRect().left
  }
  const hasSelection = doc => {
    const sel = doc.getSelection()
    return !!sel && !sel.isCollapsed && !!sel.toString().trim()
  }
  const attachTap = doc => {
    if (doc.__erTapped) return
    doc.__erTapped = true
    let start = null
    doc.addEventListener('pointerdown', e => {
      if (!e.isPrimary) return
      // travel is measured in screen coords: the page moves under the finger
      start = { id: e.pointerId, t: Date.now(), sx: e.screenX, sy: e.screenY,
        x: visualX(doc, e), selecting: hasSelection(doc) }
    }, { passive: true })
    doc.addEventListener('pointercancel', () => { start = null }, { passive: true })
    doc.addEventListener('pointerup', e => {
      if (e.pointerId !== start?.id) return
      const { t, sx, sy, x, selecting } = start
      start = null
      if (Date.now() - t > TAP_MS) return
      if (Math.hypot(e.screenX - sx, e.screenY - sy) > TAP_SLOP) return // swipe
      if (selecting || hasSelection(doc)) return     // making or clearing a selection
      if (e.target.closest?.('a[href]')) return      // links: view handles them
      const { width } = view.getBoundingClientRect()
      const side = x < width * 0.25 ? 'left' : x > width * 0.75 ? 'right' : null
      if (!side) return onCenterTap?.()
      flashEdge(side)
      turnToward(side)
    }, { passive: true })
  }
  // ---- wheel-to-turn: same iframe caveat as taps — attach per section doc.
  // Deltas accumulate to a threshold, then a short lock swallows trackpad
  // momentum so one gesture = one page turn.
  const attachWheel = (doc, target, onlyInView = false) => {
    if (target.__erWheeled) return
    target.__erWheeled = true
    let accum = 0, lockUntil = 0, dir = 0
    // foliate's paginator holds a brief navigation lock (page scroll + a
    // 100ms settle); a turn requested in that window is silently DROPPED.
    // An immediate wheel reversal lands exactly there, so verify the turn
    // took effect and retry briefly if it didn't.
    const turnWithRetry = (d, tries = 4) => {
      const before = view.lastLocation?.fraction
      Promise.resolve(d > 0 ? view.next() : view.prev())
        .catch(() => {})
        .then(() => {
          if (tries > 0 && view.lastLocation?.fraction === before)
            setTimeout(() => turnWithRetry(d, tries - 1), 150)
        })
    }
    doc.addEventListener('wheel', e => {
      if (e.ctrlKey) return                        // browser pinch/ctrl+zoom
      if (Math.abs(e.deltaX) > Math.abs(e.deltaY)) return // horizontal: ignore
      // main-document listener: only turn pages for wheel over the book —
      // never over the menu sheet, top bar or seek bar
      if (onlyInView && e.target !== view && !e.target.closest?.('foliate-view')) return
      e.preventDefault()
      const now = Date.now()
      if (now < lockUntil) {
        // swallow same-direction trackpad momentum, but let a REVERSED
        // gesture turn back immediately (don't eat the reader's input)
        if ((e.deltaY > 0 ? 1 : -1) === dir) return
        accum = 0
      }
      accum += e.deltaY
      if (Math.abs(accum) < 60) return
      dir = accum > 0 ? 1 : -1
      turnWithRetry(dir)
      accum = 0
      lockUntil = now + 250
    }, { passive: false })
  }

  // ---- text selection → quotes/highlights (per section doc, like taps) ----
  // 'selectionchange' fires constantly during drag; debounce and only report
  // settled selections with actual text (or null when cleared).
  const attachSelection = doc => {
    if (doc.__erSelHook) return
    doc.__erSelHook = true
    let timer = null
    doc.addEventListener('selectionchange', () => {
      clearTimeout(timer)
      timer = setTimeout(() => {
        const sel = doc.getSelection()
        const text = sel?.toString()?.trim()
        if (!sel || sel.isCollapsed || !text) return onSelection?.(null)
        // resolve the section index for this doc (contents are few)
        const c = (view.renderer?.getContents?.() ?? []).find(x => x.doc === doc)
        if (!c) return
        try {
          const cfi = view.getCFI(c.index, sel.getRangeAt(0))
          onSelection?.({ text, cfi })
        } catch { /* exotic range — ignore */ }
      }, 120)
    })
  }

  // ---- annotation drawing (kind → overlayer style) ----
  view.addEventListener('draw-annotation', ({ detail: { draw, annotation } }) => {
    draw(annotation.kind === 'quote' ? Overlayer.highlight : Overlayer.underline,
      { color: annotation.color })
  })
  // tapping an existing highlight/quote in the text
  view.addEventListener('show-annotation', ({ detail }) => onAnnotationClick?.(detail))
  // a section doc gained its overlay: main re-draws persisted annotations
  view.addEventListener('create-overlay', ({ detail }) => onOverlayReady?.(detail))

  // register BEFORE open(): the first section may load during init()
  view.addEventListener('load', ({ detail: { doc } }) => {
    if (doc.body) contentRTL = doc.defaultView?.getComputedStyle(doc.body).direction === 'rtl'
    attachTap(doc)
    attachWheel(doc, doc)
    attachSelection(doc)
    // touching the page moves focus into its iframe, whose key events never
    // reach the app document: hand them over
    doc.addEventListener('keydown', e => onKeydown?.(e))
  })
  attachWheel(view.ownerDocument, view, true) // wheel on the view (blank spots)

  // ---- theming + typography ----
  let currentTheme = theme
  let currentFontScale = fontScale
  let currentFont = font             // { css, stack } | null: the book's own
  let currentLineHeight = lineHeight // number | null: the book's own
  // pre-paginated pages (CBZ, fixed-layout EPUBs) are pictures of a page
  const canSetTypography = book.rendition.layout !== 'pre-paginated'
  // the reader's explicit choices must win over the book's stylesheet
  const typographyCSS = () => [
    currentFont && `${currentFont.css}
      body, body *:not(pre, code, kbd, samp, svg, math, :is(pre, code, kbd, samp, svg, math) *) {
        font-family: ${currentFont.stack} !important }`,
    currentLineHeight && `body, :is(p, li, dd, dt, blockquote, div, section, article, td, th,
        figcaption, span, a, em, i, b, strong) { line-height: ${currentLineHeight} !important }`,
  ].filter(Boolean).join('\n')
  // content CSS shared by the reader and footnote popup views
  const contentCSS = () => `:root { background: ${currentTheme.bg}; color: ${currentTheme.fg} }
      html { background: ${currentTheme.bg}; color-scheme: ${currentTheme.bg === '#fbf7f0' ? 'light' : 'dark'} }
      html, body { background: ${currentTheme.bg} }
      html { font-size: ${Math.round(currentFontScale * 100)}% }
      body { line-height: ${DEFAULT_LINE_HEIGHT}; font-kerning: normal; hanging-punctuation: allow-end }
      p { text-align: justify; text-wrap: pretty; hyphens: auto }
      ${typographyCSS()}`
  const applyStyles = () => {
    const css = contentCSS()
    try { view.renderer?.setStyles?.(css) } catch { /* older API */ }
  }
  // text metrics changed: measure the pages again once the font is in use
  // (the paginator returns to its anchor, so the reader's place is kept)
  const restyle = async () => {
    applyStyles()
    sectionPages.clear()
    if (!canSetTypography) return
    const doc = view.renderer?.getContents?.()[0]?.doc
    if (!doc?.body) return
    void doc.body.offsetHeight // starts loading the fonts this text needs
    await doc.fonts.ready
    if (view.isConnected) view.renderer.render()
  }

  await view.open(book)
  setAttrs()
  applyStyles() // before the first render, so it is laid out only once
  // NOTE: init() must ALWAYS be called — with no lastLocation it falls through
  // to `next()`, which is what creates the internal view and triggers the
  // first render. Skipping it leaves the paginator idle (blank screen).
  // RESTORE BY CFI, not by the whole saved locator: resolveNavigation checks
  // `target.fraction` FIRST, and the locator object carries a book-wide
  // fraction — a section-size-weighted approximation that lands pages away
  // from the exact position (seen on mobile relaunch: "restores one page
  // ahead"). The CFI string anchors to the exact text point.
  const restoreTarget = locator?.cfi ?? locator ?? null
  try {
    await view.init(restoreTarget != null ? { lastLocation: restoreTarget } : {})
  } catch {
    try { await view.goToFraction(0) } catch { /* book with no renderable sections */ }
  }
  // safety sweep: attach to the current section's doc. NOTE: the view element
  // has no getContents() — that API lives on the renderer. Contents can also
  // register a tick after init resolves, so retry briefly.
  const sweep = async (tries = 10) => {
    const cs = view.renderer?.getContents?.() ?? []
    if (cs.length) {
      for (const c of cs) {
        if (!c?.doc) continue
        attachTap(c.doc)
        attachWheel(c.doc, c.doc)
        attachSelection(c.doc)
      }
      return
    }
    if (tries > 0) setTimeout(() => sweep(tries - 1), 200)
  }
  sweep()

  // ---- progress + page numbers ----
  // Modes: 'book' (continuous estimate across the whole book), 'chapter'
  // (real per-chapter pages), 'off' (no label; main falls back to %).
  // The book estimate calibrates chars-per-page from the chapter currently
  // being read; visited chapters use their exact page count.
  let pnMode = pageNumberMode
  const sectionChars = new Map() // index -> measured text length
  const sectionPages = new Map() // index -> exact rendered pages (visited)
  let pageSize = '' // the page size those counts were taken at
  let lastRelocate = null

  const estimatePages = (i, charsPerPage) =>
    sectionPages.has(i) ? sectionPages.get(i)
      : Math.ceil((sectionChars.get(i) ?? 0) / (charsPerPage || 1))

  const bookNumbering = (pg, r) => {
    const cur = lastRelocate?.section?.current ?? 0
    const total = lastRelocate?.section?.total ?? 0
    const curChars = sectionChars.get(cur)
    // calibration needs the current chapter's real layout + measured text
    if (!curChars || !r?.pages) return null
    const charsPerPage = curChars / r.pages
    if (!isFinite(charsPerPage) || charsPerPage <= 0) return null
    let before = 0, after = 0
    for (let i = 0; i < cur; i++) before += estimatePages(i, charsPerPage)
    for (let i = cur + 1; i < total; i++) after += estimatePages(i, charsPerPage)
    const bookPage = before + pg
    const bookTotal = before + r.pages + after
    if (!bookTotal || bookPage > bookTotal) return null
    return { bookPage, bookTotal }
  }

  const emitRelocate = d => {
    lastRelocate = d
    const r = view.renderer
    const size = `${view.clientWidth}x${view.clientHeight}`
    if (size !== pageSize) { sectionPages.clear(); pageSize = size }
    // remember exact rendered page counts of chapters we've visited
    if (r?.pages > 0 && d.section?.current != null)
      sectionPages.set(d.section.current, r.pages)
    let label = null, footer = ''
    if (pnMode !== 'off') {
      const pg = r?.pages > 0 ? Math.min(Math.max(r.page + 1, 1), r.pages) : null
      if (d.pageItem) {
        // publisher page-list: exact print-style pages
        label = tf('page_print', d.pageItem.current, d.pageItem.total)
        footer = String(d.pageItem.current)
      } else if (pg != null) {
        const book = pnMode === 'book' ? bookNumbering(pg, r) : null
        if (book) {
          label = tf('page_of', book.bookPage, book.bookTotal)
          footer = String(book.bookPage)
        } else {
          label = tf('page_of', pg, r.pages)
          footer = String(pg)
        }
      } else if (d.section?.current != null) {
        label = `${d.section.current + 1} / ${d.section.total}`
      }
    }
    // print the page number in the paginator's footer margin slot
    // (bottom of the page, like a real book)
    const foot = r?.feet?.[0]
    if (foot && foot.textContent !== footer) foot.textContent = footer
    // foliate's lastLocation carries a DOM Range (not structured-cloneable);
    // strip it — resolveNavigation restores from `fraction`/`cfi` anyway.
    const { range, ...loc } = view.lastLocation ?? {}
    onRelocate?.({
      fraction: d.fraction ?? 0,
      locator: loc && loc.fraction != null ? loc : null,
      tocHref: d.tocItem?.href ?? null,
      label,
    })
  }

  view.addEventListener('relocate', e => emitRelocate(e.detail))
  // the opening position was reported before this listener existed: pass it on
  // once the app holds the engine handle
  setTimeout(() => {
    if (!lastRelocate && view.isConnected && view.lastLocation) emitRelocate(view.lastLocation)
  })

  // measure every section's text length once, in the background — the
  // book-wide estimate is calibrated from these. Re-emit afterwards so the
  // label upgrades from per-chapter to book-wide without a page turn.
  ;(async () => {
    const sections = book?.sections ?? []
    for (let i = 0; i < sections.length; i++) {
      if (sectionChars.has(i)) continue
      try {
        const live = (view.renderer?.getContents?.() ?? []).find(c => c.index === i)
        const doc = live?.doc ?? await sections[i].createDocument?.()
        if (doc?.body) sectionChars.set(i, doc.body.textContent.length)
      } catch { /* unmeasurable section — contributes 0 pages */ }
    }
    if (lastRelocate) emitRelocate(lastRelocate)
  })()

  // ---- footnotes: noteref links open an inline popup instead of
  // navigating away from the page. The handler renders the footnote into
  // a detached mini <foliate-view> and hands it to the app. ----
  const footnoteHandler = new FootnoteHandler()
  let footnoteAnchorPos = null
  footnoteHandler.addEventListener('before-render', ({ detail: { view: fv } }) => {
    // a detached iframe never fires load — the app must place the fragment
    // view in its FINAL home now (moving an attached foliate-view later
    // would reload the iframe and wipe the extracted footnote)
    fv.style.display = 'none'
    onFootnotePrepare?.(fv)
    // scrollable single column — set BEFORE the first render: changing flow
    // afterwards would re-render the section and wipe the extracted footnote
    try { fv.renderer?.setAttribute?.('flow', 'scrolled') } catch { /* noop */ }
    try { fv.renderer?.setStyles?.(contentCSS()) } catch { /* default styling */ }
  })
  footnoteHandler.addEventListener('render', ({ detail }) => {
    onFootnote?.({ ...detail, anchor: footnoteAnchorPos })
  })
  view.addEventListener('link', e => {
    const { a } = e.detail
    // visual position of the reference (iframe coords -> outer page)
    try {
      const frame = a.ownerDocument.defaultView.frameElement
      const fr = frame.getBoundingClientRect()
      const ar = a.getBoundingClientRect()
      footnoteAnchorPos = { x: fr.left + ar.left, y: fr.top + ar.bottom }
    } catch { footnoteAnchorPos = null }
    const handled = footnoteHandler.handle(book, e)
    if (handled) e.preventDefault() // stay on the page; the popup shows it
  })

  return {
    engineKind: 'foliate',
    metadata: {
      title: book?.metadata?.title,
      author: Array.isArray(book?.metadata?.author)
        ? book.metadata.author.map(a => a?.name ?? a).join(', ')
        : book?.metadata?.author,
    },
    async getCover() { return book?.getCover?.() ?? null },
    getTOC() { return book?.toc ?? [] },
    prev: () => turn(-1),
    next: () => turn(1),
    // toward a side of the screen: follows the book's reading direction
    goLeft: () => turnToward('left'),
    goRight: () => turnToward('right'),
    isRTL,
    // complete a page turn that is still sliding (reports its position)
    settle: () => view.renderer?.finishTurn?.(),
    // ...and, at a chapter's edge, the loading of the next one
    turnDone: () => view.renderer?.turnDone,
    goTo: target => view.goTo(target),
    goToFraction: frac => view.goToFraction(frac),
    // jump to a search match and select it on the page
    selectMatch: cfi => view.select(cfi),
    deselect: () => view.deselect(),
    // page-number mode: 'book' | 'chapter' | 'off' — re-labels immediately
    setPageNumberMode: mode => {
      if (pnMode === mode) return
      pnMode = mode
      if (lastRelocate) emitRelocate(lastRelocate)
    },
    // re-label in the current UI language
    refreshLabel: () => { if (lastRelocate) emitRelocate(lastRelocate) },
    // async generator: yields {progress}, {label, subitems:[{cfi, excerpt}]}, 'done'
    search: query => view.search({ query }),
    clearSearch: () => view.clearSearch(),
    // annotations: {cfi, kind, color, note} — drawn via the engine's
    // draw-annotation wiring; remove by cfi
    addAnnotation: a => view.addAnnotation({ value: a.cfi, ...a }),
    deleteAnnotation: cfi => view.deleteAnnotation({ value: cfi }),
    // current position for bookmarks: CFI (restorable via goTo)
    getLocation: () => ({
      cfi: view.lastLocation?.cfi ?? null,
      fraction: view.lastLocation?.fraction ?? 0,
    }),
    // the book's declared language (BCP-47-ish, e.g. 'en') — source hint
    // for translation; null when unknown
    getLanguage: () => view.language?.canonical ?? null,
    // ---- TTS (reflowable formats only) ----
    initTTS: () => view.initTTS(),
    getTTS: () => view.tts ?? null,
    setTheme: t => { currentTheme = t; applyStyles() },
    adjustFont: delta => {
      currentFontScale = Math.min(2.5, Math.max(0.6, currentFontScale + delta))
      restyle()
      return currentFontScale
    },
    fontScale: () => currentFontScale,
    canSetTypography,
    defaultLineHeight: DEFAULT_LINE_HEIGHT,
    // font: { css, stack } from fonts.js; null for either = the book's own
    setTypography: ({ font, lineHeight }) => {
      currentFont = font
      currentLineHeight = lineHeight
      return restyle()
    },
    destroy: () => { try { view.destroy?.() } catch {} view.remove() },
  }
}
