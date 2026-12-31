// Engine for reflowable formats: EPUB 2/3, MOBI, AZW3/KF8, FB2, CBZ.
// Powered by foliate-js (MIT) — <foliate-view> custom element.

import { makeBook } from '../vendor/foliate-js/view.js'
import '../vendor/foliate-js/view.js' // registers <foliate-view>
import { Overlayer } from '../vendor/foliate-js/overlayer.js'
import { FootnoteHandler } from '../vendor/foliate-js/footnotes.js'
import { countPages } from './page-counter.js'
import { createReadingHelp } from './inline-translation.js'
import { tf } from '../i18n.js'
import { textOf, authorText } from '../names.js'

const DEFAULT_LINE_HEIGHT = 1.55
const LAYOUT_VERSION = 2 // raise when saved page counts become wrong or change shape

/**
 * Open a book file in a container.
 * Returns an engine handle:
 *   { metadata, getTOC, prev, next, goLeft, goRight, isRTL, goTo, goToFraction, getPages, goToPage, getTOCPage, setTheme, adjustFont, setTypography,
 *     search, selectMatch, clearSearch, addAnnotation, deleteAnnotation,
 *     getLocation, initTTS, getTTS, speakFromPage, clearSpoken, getSpokenLanguage, getChapter, nextSection, destroy, engineKind: 'foliate' }
 * Callbacks: onRelocate, onCenterTap, onKeydown (keys pressed in the book),
 *    onSelection (text selected / cleared),
 *   onAnnotationClick (existing highlight tapped), onOverlayReady (section
 *   doc ready — main re-draws persisted annotations), onTurn (the reader
 *   turned a page by tap, swipe or wheel), onPageCounts (page counts to keep
 *   for next time; handed back as `pageCounts`).
 * Reading help (translations in the page, see inline-translation.js): translate,
 *   onHelpError, onHelpOffPage; `barsShown()` tells whether the app's bars
 *   cover the page. Switched on with setReadingHelp().
 */
export async function createFoliateReader({
  container, file, locator, theme, fontScale = 1, font = null, lineHeight = null, pageNumberMode = 'book',
  pageCounts = null, onPageCounts, onTurn,
  onRelocate, onCenterTap, onSelection, onAnnotationClick, onOverlayReady,
  onFootnotePrepare, onFootnote, onKeydown,
  translate, onHelpError, onHelpOffPage, barsShown,
}) {
  const book = await makeBook(file)
  // single page on every screen size: pre-paginated books (CBZ, fixed-layout
  // EPUBs) must not pair pages into spreads on wide screens. Reflowable
  // formats ignore this property (their column count is set below).
  book.rendition = { ...book.rendition, spread: 'none' }
  const view = document.createElement('foliate-view')
  container.append(view)

  // comfortable typography: real page margins on phones and desktop
  // (shared with the page counter, which must lay pages out identically)
  const setLayout = r => {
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
  }
  const setAttrs = () => {
    const r = view.renderer
    if (!r) return
    setLayout(r)
    // slide between pages, unless the reader asked for less motion
    r.toggleAttribute('animated', !matchMedia('(prefers-reduced-motion: reduce)').matches)
  }

  // ---- page turns: the paginator silently DROPS a turn requested while
  // another is in progress, so quick taps used to get lost. Queue them (a few
  // at most, so a held-down key doesn't keep turning after release).
  const MAX_QUEUED_TURNS = 3
  let queuedTurns = 0
  let turnChain = Promise.resolve()
  const whenFree = move => turnChain = turnChain.then(async () => {
    // a swipe or wheel turn may hold the paginator's lock
    for (let i = 0; i < 40 && view.renderer?.locked; i++)
      await new Promise(r => setTimeout(r, 25))
    await move()
  }).catch(() => {})
  const turn = dir => {
    if (queuedTurns > MAX_QUEUED_TURNS) return turnChain
    queuedTurns++
    return whenFree(() => dir > 0 ? view.next() : view.prev())
      .finally(() => { queuedTurns-- })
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

  const help = createReadingHelp({
    view, translate, onError: onHelpError, onOffPage: onHelpOffPage,
  })
  // while the middle of the page translates, this top strip shows the bars
  const TOP_STRIP = 0.12
  let helpedAt = 0 // when a tap was last used for a translation
  const visualY = (doc, e) => {
    const frame = doc.defaultView.frameElement.getBoundingClientRect()
    const page = view.getBoundingClientRect()
    return (frame.top + e.clientY - page.top) / page.height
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
      if (!side) {
        // with the bars up, a tap goes back to reading
        if (!barsShown?.() && visualY(doc, e) > TOP_STRIP && help.tap(doc, e)) {
          helpedAt = Date.now()
          return
        }
        return onCenterTap?.()
      }
      onTurn?.()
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
      onTurn?.()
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
        const text = sel && help.selectedText(sel).trim()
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
  // ---- read aloud: mark the spoken sentence ----
  // Drawn, not selected: a selection opens the selection bar and blocks taps.
  const SPOKEN = 'everyread-spoken'
  const drawSpoken = rects => {
    const mark = Overlayer.highlight(rects)
    mark.classList.add('er-spoken')
    mark.style.fill = 'var(--accent)' // follows the theme
    return mark
  }
  const clearSpoken = () => {
    for (const { overlayer } of view.renderer?.getContents?.() ?? []) overlayer?.remove(SPOKEN)
  }
  const showSpoken = range => {
    const doc = range.startContainer.ownerDocument
    view.renderer.getContents().find(c => c.doc === doc)?.overlayer
      ?.add(SPOKEN, range, drawSpoken, { passive: true })
    return view.renderer.showAnchor?.(range)
  }

  // tapping an existing highlight/quote in the text
  // (unless that tap just asked for a translation: the list would cover it)
  view.addEventListener('show-annotation', ({ detail }) => {
    if (Date.now() - helpedAt > 400) onAnnotationClick?.(detail)
  })
  // a section doc gained its overlay: main re-draws persisted annotations
  view.addEventListener('create-overlay', ({ detail }) => onOverlayReady?.(detail))

  // register BEFORE open(): the first section may load during init()
  view.addEventListener('load', ({ detail: { doc } }) => {
    help.onLoad()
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
      html { background: ${currentTheme.bg}; color-scheme: ${currentTheme.bg === '#16191f' ? 'dark' : 'light'} }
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
    if (!canSetTypography) return
    const doc = view.renderer?.getContents?.()[0]?.doc
    if (!doc?.body) return
    void doc.body.offsetHeight // starts loading the fonts this text needs
    await doc.fonts.ready
    if (view.isConnected) view.renderer.render()
  }

  if (!canSetTypography) view.classList.add('fixed-layout')
  await view.open(book)
  view.renderer.addEventListener('swipeturn', () => onTurn?.())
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

  // ---- Contents entries: which section each one leads to ----
  const flatHrefs = items => (items ?? []).flatMap(it => [it.href, ...flatHrefs(it.subitems)])
  const tocHrefs = flatHrefs(book.toc).filter(Boolean)
  const tocSections = new Map()
  for (const href of tocHrefs) {
    try {
      const index = (await book.resolveHref(href))?.index
      if (book.sections[index]) tocSections.set(href, index)
    } catch { /* leads nowhere */ }
  }

  // ---- progress + page numbers ----
  // Modes: 'book' (pages of the whole book), 'chapter' (pages of this chapter),
  // 'off'. A page is one screenful: every turn adds exactly 1. Book numbers
  // need every chapter's real page count, taken in the background; until then
  // there is no label (main shows the percentage) — never an estimate.
  let pnMode = pageNumberMode
  let lastRelocate = null
  let position = null // { index, page, pages, settled } of the last relocate
  // counts belong to one layout: page size + everything that reflows text
  const MAX_LAYOUTS = 6
  const countsByLayout = new Map(Object.entries(pageCounts ?? {}))
  // counts: pages per section; starts: where Contents entries begin (page-counter.js)
  let layout = '', counts = null, starts = {}, counting = null
  const layoutKey = () => {
    const { width, height } = view.getBoundingClientRect()
    return [LAYOUT_VERSION, Math.round(width), Math.round(height),
      currentFontScale.toFixed(2), currentLineHeight ?? '', currentFont?.stack ?? ''].join('|')
  }
  const keepCounts = () => {
    countsByLayout.delete(layout) // re-insert as the most recent
    countsByLayout.set(layout, { counts, starts })
    while (countsByLayout.size > MAX_LAYOUTS)
      countsByLayout.delete(countsByLayout.keys().next().value)
    onPageCounts?.(Object.fromEntries(countsByLayout))
  }
  const updateCounts = () => {
    if (!canSetTypography) return
    const key = layoutKey()
    if (key !== layout) {
      layout = key
      counting?.abort()
      counting = null
      ;({ counts, starts } = countsByLayout.get(key) ?? { counts: null, starts: {} })
    }
    if (counts || counting || pnMode !== 'book' || help.mode === 'all') return
    const run = counting = new AbortController()
    // wait a moment: sizes and settings tend to change several times in a row
    setTimeout(async () => {
      if (run.signal.aborted) return
      const result = await countPages({
        file, view, signal: run.signal, hrefs: tocHrefs,
        setup: r => { setLayout(r); r.setStyles(contentCSS()) },
        busy: () => view.renderer?.locked,
      }).catch(e => { console.error('everyread: page count failed', e); return null })
      if (run.signal.aborted || !result) return
      counting = null
      ;({ counts, starts } = result)
      keepCounts()
      if (lastRelocate) report()
    }, 300)
  }
  const sum = list => list.reduce((a, b) => a + b, 0)
  // open translations make this chapter longer, but only for now: such a count
  // is used while they show and never kept
  const countsNow = () => help.active && position?.pages > 0 && counts[position.index]
    ? counts.map((n, i) => i === position.index ? position.pages : n) : counts
  // { page, total } in the current mode, or null while there is no number
  const getPages = () => {
    if (pnMode === 'off' || !position) return null
    const { index, page, pages, settled } = position
    if (!canSetTypography) return { page: index + 1, total: lastRelocate.section.total }
    if (!(pages > 0)) return null
    // chapters grow as their translations arrive: no lasting page numbers
    if (help.mode === 'all') return null
    const current = Math.min(Math.max(page, 1), pages)
    if (pnMode === 'chapter') return { page: current, total: pages }
    if (!counts?.[index]) return null // not counted yet, or outside the reading order
    if (settled && !help.active && counts[index] !== pages) { // the page on screen is the truth
      counts = counts.map((n, i) => i === index ? pages : n)
      keepCounts()
    }
    const now = countsNow()
    return { page: sum(now.slice(0, index)) + current, total: sum(now) }
  }
  /** The page a Contents entry leads to, in book numbers; null = no number. */
  const getTOCPage = href => {
    const index = tocSections.get(href)
    if (pnMode !== 'book' || index == null || help.mode === 'all') return null
    if (!canSetTypography) return index + 1
    if (!counts?.[index]) return null
    return sum(countsNow().slice(0, index)) + Math.min(starts[href] ?? 1, counts[index])
  }
  const pageLabel = () => {
    const p = getPages()
    if (!p) return null
    return canSetTypography ? tf('page_of', p.page, p.total) : `${p.page} / ${p.total}`
  }
  /** Go to a page, numbered as getPages() numbers them. */
  const goToPage = n => {
    const now = getPages()
    if (!now) return
    let page = Math.min(Math.max(n, 1), now.total)
    let index = position.index, pages = now.total
    if (!canSetTypography) index = page - 1
    else if (pnMode === 'book') {
      const all = countsNow()
      index = 0
      while (page > all[index]) page -= all[index++]
      pages = all[index]
    }
    // the paginator turns a fraction of a chapter into round(fraction * (pages - 1))
    const anchor = canSetTypography && pages > 1 ? (page - 1) / (pages - 1) : 0
    return whenFree(() => view.renderer.goTo({ index, anchor }))
  }

  const emitRelocate = d => {
    lastRelocate = d
    const r = view.renderer
    position = {
      index: d.section?.current ?? 0,
      page: r?.page, pages: r?.pages - 2, // minus the blank pages around a chapter
      settled: r?.getContents?.()[0]?.doc?.fonts.status === 'loaded',
    }
    updateCounts()
    report()
    help.onRelocate()
  }
  const report = () => {
    // foliate's lastLocation carries a DOM Range (not structured-cloneable);
    // strip it — resolveNavigation restores from `fraction`/`cfi` anyway.
    const { range, ...loc } = view.lastLocation ?? {}
    onRelocate?.({
      fraction: lastRelocate.fraction ?? 0,
      locator: loc && loc.fraction != null ? loc : null,
      tocHref: lastRelocate.tocItem?.href ?? null,
      label: pageLabel(),
    })
  }

  view.addEventListener('relocate', e => emitRelocate(e.detail))
  // the opening position was reported before this listener existed: pass it on
  // once the app holds the engine handle
  setTimeout(() => {
    if (!lastRelocate && view.isConnected && view.lastLocation) emitRelocate(view.lastLocation)
  })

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
      title: textOf(book?.metadata?.title),
      author: authorText(book?.metadata?.author),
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
    getPages,
    goToPage,
    getTOCPage,
    // jump to a search match and select it on the page
    selectMatch: cfi => view.select(cfi),
    deselect: () => view.deselect(),
    // page-number mode: 'book' | 'chapter' | 'off' — re-labels immediately
    setPageNumberMode: mode => {
      if (pnMode === mode) return
      pnMode = mode
      updateCounts()
      if (lastRelocate) report()
    },
    // re-label in the current UI language
    refreshLabel: () => { if (lastRelocate) report() },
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
    // translations in the page: { mode: 'off' | 'tap' | 'all', src, tgt }
    canHelp: canSetTypography,
    setReadingHelp: async next => {
      await help.set(next)
      if (lastRelocate) { updateCounts(); report() }
    },
    // ---- TTS (reflowable formats only) ----
    initTTS: () => view.initTTS('sentence', showSpoken),
    getTTS: () => view.tts ?? null,
    // SSML from the page in view on (or from where it was paused on this page)
    speakFromPage: () => {
      const { tts } = view, page = view.lastLocation?.range
      return page?.startContainer.ownerDocument === tts?.doc ? tts?.from(page) : tts?.start()
    },
    // remove the mark from the sentence spoken last
    clearSpoken,
    // The language to read this chapter in. Hebrew books often declare English,
    // or nothing; their letters tell. null when unknown.
    getSpokenLanguage: () => {
      const declared = view.language?.canonical ?? null
      if (/^(he|iw|yi)\b/i.test(declared ?? '')) return declared
      const text = view.renderer?.getContents?.()[0]?.doc?.body?.textContent ?? ''
      const count = letters => text.match(letters)?.length ?? 0
      return count(/[\u05d0-\u05ea]/g) > count(/[a-z]/gi) ? 'he' : declared
    },
    // the Contents entry the page in view belongs to; null without one
    getChapter: () => view.lastLocation?.tocItem?.href ?? null,
    nextSection: () => whenFree(() => view.renderer.nextSection()),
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
    destroy: () => { counting?.abort(); help.destroy(); try { view.destroy?.() } catch {} view.remove() },
  }
}
