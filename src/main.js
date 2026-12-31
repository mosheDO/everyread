// Everyread — app shell: routing, theming (shell + content), reader menu
// (TOC + settings), progress slider, immersive mode, tap/swipe navigation.

import './styles.css'
import { registerSW } from 'virtual:pwa-register'
import * as db from './db.js'
import { findFix, sayAs, wordOf } from './say-as.js'
import { initLibrary, render, importFiles, addMissingPdfCovers, showAppToast } from './library.js'
import { ensureToken, forgetToken, getUserEmail, hasToken, preloadGis } from './drive.js'
import { backupToDrive, restoreFromDrive, pullFromDrive, deleteFromDrive, isFurther } from './sync.js'
import * as googleConfig from './config.js'
import { handleBack } from './back.js'
import { bookFile, canShare, fileName, saveFile } from './book-file.js'
import { createWakeLock } from './wake-lock.js'
import { icon } from './icons.js'
import { FONTS, loadFont } from './fonts.js'
import { isPremium } from './premium.js'
import { countVisit, countsVisits, setCountsVisits } from './visit-count.js'
import {
  TRANSLATE_LANGS, translate, sourceOf, translateTarget, setTranslateTarget, baseLang, deviceStatus, prepareDevice,
} from './translate.js'
import { t, tf, LANGUAGES, uiLang, setUiLang, applyUiLang, fmtDate, fmtDateTime } from './i18n.js'

const libraryView = document.getElementById('library-view')
const readerView = document.getElementById('reader-view')
const readerContainer = document.getElementById('reader-container')
const readerTitle = document.getElementById('reader-title')
const pageFoot = document.getElementById('page-foot')
const backBtn = document.getElementById('back-btn')
const menuBtn = document.getElementById('menu-btn')
const themeMeta = document.querySelector('meta[name="theme-color"]')

const sheetBackdrop = document.getElementById('sheet-backdrop')
const readerSheet = document.getElementById('reader-sheet')
const sheetTabs = document.getElementById('sheet-tabs')
const tocWrap = document.getElementById('toc-wrap')
const fontDec = document.getElementById('font-dec')
const fontInc = document.getElementById('font-inc')
const readerThemeRow = document.getElementById('reader-theme-row')
const slider = document.getElementById('progress-slider')
const seekLabel = document.getElementById('seek-label')
const gotoForm = document.getElementById('goto-form')
const gotoLabel = document.getElementById('goto-label')
const gotoInput = document.getElementById('goto-input')
const gotoTotal = document.getElementById('goto-total')

// v0.3 features
const bookmarkBtn = document.getElementById('bookmark-btn')
const listenBtn = document.getElementById('listen-btn')
const selectionBar = document.getElementById('selection-bar')
const selectionText = document.getElementById('selection-text')
const selHighlightBtn = document.getElementById('sel-highlight')
const selQuoteBtn = document.getElementById('sel-quote')
const selDismissBtn = document.getElementById('sel-dismiss')
const selLookupBtn = document.getElementById('sel-lookup')
const selSayBtn = document.getElementById('sel-say')
const selTranslateBtn = document.getElementById('sel-translate')
const translateTargetSel = document.getElementById('translate-target')
const dictPop = document.getElementById('dict-pop')
const dictBody = document.getElementById('dict-body')
const dictCloseBtn = document.getElementById('dict-close')
const footnotePop = document.getElementById('footnote-pop')
const footnoteBody = document.getElementById('footnote-body')
const pageGuide = document.getElementById('page-guide')
const GUIDE_SEEN = 'everyread-guide-seen'
const BARS_HINT_SEEN = 'everyread-bars-hint-seen'
const searchForm = document.getElementById('search-form')
const searchInput = document.getElementById('search-input')
const searchStatus = document.getElementById('search-status')
const searchResults = document.getElementById('search-results')
const quotesList = document.getElementById('quotes-list')
const bookmarksList = document.getElementById('bookmarks-list')
const SHEET_PANELS = {
  toc: document.getElementById('sheet-tab-toc'),
  search: document.getElementById('sheet-tab-search'),
  quotes: document.getElementById('sheet-tab-quotes'),
  bookmarks: document.getElementById('sheet-tab-bookmarks'),
  settings: document.getElementById('sheet-tab-settings'),
}

const HIGHLIGHT_COLOR = '#ffcf33'
const QUOTE_COLOR = '#7bb661'
const pageModeRow = document.getElementById('page-mode-row')
const autoResumeToggle = document.getElementById('auto-resume-toggle')

// ---------- auto-resume on launch (per-user setting) ----------
const autoResume = () => localStorage.getItem('everyread-auto-resume') !== '0'
autoResumeToggle.addEventListener('click', () => {
  localStorage.setItem('everyread-auto-resume', autoResume() ? '0' : '1')
  updateAutoResumeToggle()
})
function updateAutoResumeToggle() {
  autoResumeToggle.textContent = autoResume() ? t('on') : t('off')
  autoResumeToggle.classList.toggle('active', autoResume())
}

/** Launch: open the most recently read unfinished book, like a native
 *  reader app. Reaching the library stays one back-press away. */
async function maybeAutoResume() {
  if (!autoResume()) return
  const books = await db.listBooks().catch(() => [])
  let bestId = null, bestAt = 0
  for (const b of books) {
    const st = await db.getState(b.id).catch(() => null)
    if (!st) continue
    // same rule as the continue banner
    if (!((st.fraction ?? 0) > 0) || db.isFinished(st)) continue
    if ((st.updatedAt ?? 0) > bestAt) { bestAt = st.updatedAt ?? 0; bestId = b.id }
  }
  if (bestId) await openBook(bestId)
}

// ---------- page-number mode (per-user setting) ----------
const PAGE_MODES = ['book', 'chapter', 'off']
const pageNumberMode = () => {
  const m = localStorage.getItem('everyread-page-numbers')
  return PAGE_MODES.includes(m) ? m : 'book'
}
pageModeRow.addEventListener('click', e => {
  const btn = e.target.closest('button[data-page-mode]')
  if (!btn) return
  localStorage.setItem('everyread-page-numbers', btn.dataset.pageMode)
  engine?.setPageNumberMode?.(btn.dataset.pageMode)
  setReadouts(lastLabel, lastFraction)
  markActivePageMode()
})
function markActivePageMode() {
  for (const b of pageModeRow.querySelectorAll('button'))
    b.classList.toggle('active', b.dataset.pageMode === pageNumberMode())
}

// ---------- themes ----------
// Full shell palettes + content (book page) colors per theme.
const THEMES = {
  light: {
    content: { bg: '#fbf7f0', fg: '#2a2620' },
    shell: { bg: '#f2ede4', bg2: '#e9e2d6', card: '#ded5c6', fg: '#2a2620', dim: '#7a715f', accent: '#c07a30' },
    meta: '#e9e2d6',
  },
  sepia: {
    content: { bg: '#f4e8d0', fg: '#4a3b28' },
    shell: { bg: '#eadfc8', bg2: '#e0d3b6', card: '#d5c6a4', fg: '#4a3b28', dim: '#8a7a5c', accent: '#b5762a' },
    meta: '#e0d3b6',
  },
  dark: {
    content: { bg: '#16191f', fg: '#d6d2c8' },
    shell: { bg: '#14171e', bg2: '#1e2433', card: '#232b3d', fg: '#e8e4da', dim: '#8b93a3', accent: '#f2a65a' },
    meta: '#1e2433',
  },
}
const themeName = () => localStorage.getItem('everyread-theme') ?? 'dark'
const theme = () => THEMES[themeName()] ?? THEMES.dark

function applyShellTheme() {
  const s = theme().shell
  const root = document.documentElement
  root.style.setProperty('--bg', s.bg)
  root.style.setProperty('--bg2', s.bg2)
  root.style.setProperty('--card', s.card)
  root.style.setProperty('--fg', s.fg)
  root.style.setProperty('--fg-dim', s.dim)
  root.style.setProperty('--accent', s.accent)
  root.style.setProperty('--page', theme().content.bg)
  root.style.colorScheme = theme() === THEMES.dark ? 'dark' : 'light'
  themeMeta?.setAttribute('content', theme().meta)
}

function applyContentTheme() { engine?.setTheme?.(theme().content) }

readerThemeRow.addEventListener('click', e => {
  const btn = e.target.closest('button[data-theme]')
  if (!btn) return
  localStorage.setItem('everyread-theme', btn.dataset.theme)
  applyShellTheme()
  applyContentTheme()
  markActiveThemeButton()
})
function markActiveThemeButton() {
  for (const b of readerThemeRow.querySelectorAll('button'))
    b.classList.toggle('active', b.dataset.theme === themeName())
}

// ---------- state ----------
let engine = null
let openSession = 0 // changes whenever a book opens or closes
let closing = false
let activeBook = null
let activeBookId = null
let openingId = null // the book in the reader, also while it is still loading
let pendingPatch = null
let movedAt = 0 // when the open book was last read on, not just opened
let jumping = false // going to another device's position: not reading either
let saveTimer = null
let sliderDragging = false
let tocView = null // foliate TOC tree (has setCurrentHref)
let pdfTocRows = [] // PDF outline: { el, page }
let tocPlace = null // where the reader is: foliate TOC href | PDF page
let lastLabel = null // current chapter/page label (for bookmarks)
let lastFraction = 0
let currentSelection = null // { text, cfi } while the selection bar is up
let wordFixes = {} // how read aloud says words of this book
let savedAnnotations = [] // this book's stored highlights/quotes
let bookmarkRows = [] // this book's stored bookmarks
let searchActive = false
let readingTickFn = null // per-book reading-time ticker (set by openBook)
let readingInterval = null
let refreshReadingTime = null // redraws the reading-time row (set by openBook)

// ---------- library <-> reader ----------

initLibrary({
  onOpen: openBook,
  onDelete: askRemoveBook,
  onFile: openFileModal,
  onFinish: async (id, on) => {
    await db.setFinished(id, on)
    await render()
    autoSync({ pull: false })
  },
})
backBtn.addEventListener('click', () => doCloseBook())

// ---------- Back (phone button, on-screen arrow, Escape) ----------

const wakeLock = createWakeLock({ busy: () => ttsPlaying })

/** Close the topmost open thing; the book itself comes last. */
function closeTopLayer() {
  if (!pageGuide.hidden) closePageGuide()
  else if (!fileModal.hidden) closeFileModal()
  else if (!sayModal.hidden) closeSayModal()
  else if (!dictPop.hidden) closeDictPop()
  else if (!footnotePop.hidden) closeFootnotePop()
  else if (!readerSheet.hidden) closeSheet()
  else if (!settingsModal.hidden) closeSettings()
  else if (!syncModal.hidden) closeSyncModal()
  else if (!removeModal.hidden) closeRemoveModal()
  else if (!readerView.hidden) doCloseBook()
}
const syncBack = handleBack({
  onBack: closeTopLayer,
  isOpen: () => !readerView.hidden || !settingsModal.hidden || !syncModal.hidden
    || !removeModal.hidden || !fileModal.hidden || !sayModal.hidden,
})

async function pickEngine(file, format) {
  if (format === 'pdf') {
    const { createPdfReader } = await import('./engines/pdf-engine.js')
    return opts => createPdfReader(opts)
  }
  if (format === 'txt' || format === 'md') {
    const { createTextReader } = await import('./engines/text-engine.js')
    return opts => createTextReader(opts)
  }
  const { createFoliateReader } = await import('./engines/foliate-engine.js')
  return opts => createFoliateReader(opts)
}

async function openBook(id) {
  const book = await db.getBook(id)
  if (!book) return
  const file = await db.getFile(id).catch(e => {
    console.error('everyread: could not read the book file', e)
    return null
  })
  if (!file) return showAppToast(t('file_missing'))
  openingId = id // from here on its position belongs to the reader
  const state = await db.getState(id)
  // it was left at the end: paging back from there keeps it finished
  if (state?.finished == null && db.isFinished(state)) await db.setFinished(id, true)

  // Back can close the book while it is still loading
  const session = ++openSession
  putSettingsBack() // a book can open by itself, at launch
  libraryView.hidden = true
  readerView.hidden = false
  readerView.classList.add('immersive') // the bars would cover the first lines
  syncBack()
  wakeLock.start()
  readerTitle.textContent = book.title
  setReadouts(null, state?.fraction)
  slider.value = Math.round((state?.fraction ?? 0) * 1000)

  try {
    await loadBook({ id, book, file, state, session })
  } catch (e) {
    console.error('everyread: could not open the book', e)
    // left meanwhile, or readable all the same (say, a highlight that failed)
    if (session !== openSession || engine) return
    await doCloseBook()
    showAppToast(tf('open_failed', book.title), 9000)
  }
}

/** Second half of openBook(): the engine, and all that hangs on it. Throws when
 *  the file can't be opened. */
async function loadBook({ id, book, file, state, session }) {
  const factory = await pickEngine(file, book.format)
  if (session !== openSession) return

  // progress writes are debounced while reading and flushed on close,
  // so the last position is never lost or delayed
  // opening reports the saved position again: that isn't reading, and must not
  // make this device's position look newer than another device's
  movedAt = state?.movedAt ?? state?.updatedAt ?? 0
  const placeOf = p => p.locator?.cfi ?? p.page ?? p.fraction
  let place = null
  const persist = patch => {
    if (activeBookId == null || place === null || jumping) place = placeOf(patch) // still opening
    else if (placeOf(patch) !== place) { place = placeOf(patch); movedAt = Date.now() }
    pendingPatch = { ...patch, movedAt }
    clearTimeout(saveTimer)
    saveTimer = setTimeout(async () => {
      if (activeBookId != null && pendingPatch) {
        await db.savePosition(activeBookId, pendingPatch)
        pendingPatch = null
      }
    }, 400)
  }

  // ---- reading-time stats: ticks on a timer and on every position change ----
  let readSeconds = state?.readSeconds ?? 0
  let lastTick = Date.now()
  const updateReadingTimeRow = () => {
    const el = document.getElementById('reading-time')
    if (!el) return
    el.dataset.seconds = String(Math.round(readSeconds))
    el.textContent = readSeconds < 60
      ? tf('dur_s', Math.round(readSeconds)) : fmtMinutes(readSeconds)
  }
  const tickReading = () => {
    const now = Date.now()
    const delta = (now - lastTick) / 1000
    lastTick = now
    // visible, active reading: cap the delta to skip sleep/hidden tab time
    if (delta > 0 && delta < 300
        && document.visibilityState === 'visible' && !readerView.hidden) {
      readSeconds += delta
      updateReadingTimeRow()
      // daily bucket for streaks ("today" reading) — fire and forget
      db.addReadingSeconds(delta).catch(() => {})
      updateStatsRow().catch(() => {})
    }
  }
  // tick + report current accumulated seconds (used by closeBook's final flush)
  readingTickFn = () => { tickReading(); return Math.round(readSeconds) }
  clearInterval(readingInterval) // of a book tapped just before this one
  readingInterval = setInterval(tickReading, 15000)
  refreshReadingTime = updateReadingTimeRow
  updateReadingTimeRow()

  let pageCounts = state?.pageCounts ?? null // per layout; see foliate-engine.js
  const onPosition = d => {
    wakeLock.active()
    tickReading()
    lastLabel = d.label ?? null
    lastFraction = d.fraction ?? 0
    setReadouts(d.label, d.fraction)
    if (!sliderDragging) slider.value = Math.round((d.fraction ?? 0) * 1000)
    markCurrentChapter(d.tocHref)
    updateGoto()
    showTocPages()
    persist({ fraction: d.fraction ?? 0, locator: d.locator ?? null, page: d.page ?? null,
              readSeconds: Math.round(readSeconds), pageCounts })
    refreshBookmarkIcon()
  }

  const reflowable = book.format !== 'pdf' && book.format !== 'txt' && book.format !== 'md'
  bookmarkBtn.hidden = false
  listenBtn.hidden = !reflowable

  const font = await readingFont()
  if (session !== openSession) return
  const opened = await factory({
    container: readerContainer,
    file,
    theme: theme().content,
    locator: state?.locator ?? null,
    page: state?.page ?? 1,
    fraction: state?.fraction ?? 0,
    pageNumberMode: pageNumberMode(),
    fontScale: fontScale(),
    font,
    lineHeight: lineHeight(),
    onRelocate: onPosition,
    onPage: d => {
      wakeLock.active()
      tickReading()
      lastLabel = d.label ?? null
      lastFraction = d.fraction ?? 0
      setReadouts(d.label, d.fraction)
      if (!sliderDragging) slider.value = Math.round((d.fraction ?? 0) * 1000)
      markCurrentChapter(d.page)
      updateGoto()
      persist({ fraction: d.fraction ?? 0, page: d.page ?? null, locator: null,
                readSeconds: Math.round(readSeconds) })
      refreshBookmarkIcon()
    },
    onProgress: d => {
      wakeLock.active()
      tickReading()
      lastLabel = d.label ?? null
      lastFraction = d.fraction ?? 0
      setReadouts(d.label, d.fraction)
      if (!sliderDragging) slider.value = Math.round((d.fraction ?? 0) * 1000)
      updateGoto()
      persist({ fraction: d.fraction ?? 0, readSeconds: Math.round(readSeconds) })
      refreshBookmarkIcon()
    },
    onCenterTap: toggleImmersive,
    onTurn: hideBars,
    pageCounts,
    onPageCounts: counts => { pageCounts = counts },
    onKeydown: onReaderKeydown,
    // v0.3: selection → bar; overlay ready → redraw annotations; tap → list
    onSelection: sel => {
      wakeLock.active()
      currentSelection = sel
      if (!sel) return hideSelectionBar()
      selectionText.textContent =
        sel.text.length > 90 ? sel.text.slice(0, 90) + '…' : sel.text
      // dictionary lookup: the free dictionary is English-only, so only offer
      // it for Latin-script words — other scripts (Hebrew etc.) would 404
      selLookupBtn.hidden = !/^[a-zA-Z'’-]{2,24}$/.test(sel.text.trim())
      // translation works for any script — words, phrases, sentences
      selTranslateBtn.hidden = sel.text.trim().length < 2
      selSayBtn.hidden = !engine?.initTTS || !wordOf(sel.text)
      selectionBar.hidden = false
    },
    onOverlayReady: () => {
      for (const a of savedAnnotations) engine.addAnnotation(a)
    },
    onAnnotationClick: ({ value }) => {
      const row = quotesList.querySelector(`[data-cfi="${CSS.escape(value)}"]`)
      if (row) { openSheet('quotes'); row.classList.add('flash'); setTimeout(() => row.classList.remove('flash'), 900) }
      else openSheet('quotes')
    },
    onFootnotePrepare: fv => {
      // final home before the fragment loads — never moved afterwards
      footnoteBody.replaceChildren(fv)
    },
    onFootnote: showFootnotePop,
    barsShown: () => !readerView.classList.contains('immersive'),
    translate: async (text, { online }) =>
      (await translate(text, { src: bookLang(), tgt: translateTarget(), bookId: id, online })).out,
    onHelpError: e => {
      console.warn('everyread: reading help could not translate', e)
      showAppToast(translateProblem(e, translateTarget()))
    },
    onHelpOffPage: (text, out) => {
      renderTranslation(dictBody, text, out, bookLang(), translateTarget(), false)
      dictPop.hidden = false
    },
  })
  if (session !== openSession) return opened.destroy()
  engine = opened
  activeBook = book
  activeBookId = id
  buildTOC()
  showTypography()
  await applyHelp() // before 'ready': the first tap must already do the right thing
  if (session !== openSession) return
  // load stored quotes/highlights + bookmarks for this book
  savedAnnotations = await db.listAnnotations(id).catch(() => [])
  wordFixes = state?.sayAs ?? {}
  for (const a of savedAnnotations) engine.addAnnotation(a)
  bookmarkRows = await db.listBookmarks(id).catch(() => [])
  refreshBookmarkIcon()
  // fully open: engine handle assigned, state loaded (used by tests/automation)
  readerView.dataset.ready = '1'
  if (matchMedia('(pointer: coarse)').matches && !localStorage.getItem(GUIDE_SEEN)) openPageGuide()
  else if (!localStorage.getItem(BARS_HINT_SEEN)) {
    localStorage.setItem(BARS_HINT_SEEN, '1')
    showAppToast(helpMode === 'tap' ? t('help_tap_hint') : t('immersive_hint'))
  }
  autoSync() // another device may have read on
}

async function doCloseBook() {
  if (closing || readerView.hidden) return
  closing = true
  openSession++
  try { await closeBook() } finally { closing = false }
  autoSync()
}

async function closeBook() {
  // let a page turn in progress finish, so its position is the one saved
  try {
    await engine?.settle?.()
    await Promise.race([engine?.turnDone?.(), new Promise(r => setTimeout(r, 1000))])
  } catch { /* close anyway */ }
  // flush accumulated reading time into the pending state patch before writing
  if (activeBookId != null && engine && readingTickFn) {
    pendingPatch = { ...(pendingPatch ?? {}), readSeconds: readingTickFn(), movedAt }
  }
  clearInterval(readingInterval)
  readingTickFn = null
  readingInterval = null
  refreshReadingTime = null
  pageGuide.hidden = true
  closeSheet()
  stopTTS()
  try { engine?.clearSearch?.() } catch { /* pdf/text engines don't have it */ }
  hideSelectionBar()
  readerView.classList.remove('immersive', 'help-tap')
  // flush any debounced progress write so the card is immediately accurate
  clearTimeout(saveTimer)
  try {
    if (activeBookId != null && pendingPatch) await db.savePosition(activeBookId, pendingPatch)
  } catch (e) {
    console.error('everyread: failed to flush reading state', e)
  } finally {
    pendingPatch = null
  }
  try { engine?.destroy?.() } catch { /* noop */ }
  engine = null
  helpMode = 'off'
  helpRun++
  activeBook = null
  activeBookId = openingId = null
  delete readerView.dataset.ready
  tocView = null
  pdfTocRows = []
  tocPlace = null
  savedAnnotations = []
  bookmarkRows = []
  currentSelection = null
  searchActive = false
  searchResults.replaceChildren()
  quotesList.replaceChildren()
  bookmarksList.replaceChildren()
  seekLabel.textContent = pageFoot.textContent = ''
  lastLabel = null
  bookmarkBtn.hidden = true
  listenBtn.hidden = true
  helpBtn.hidden = true
  readerContainer.innerHTML = ''
  readerView.hidden = true
  libraryView.hidden = false
  wakeLock.stop()
  syncBack()
  await render() // refresh progress bars
}

// ---------- immersive mode ----------

function toggleImmersive() {
  wakeLock.active()
  readerView.classList.toggle('immersive')
}
document.getElementById('bars-strip').addEventListener('click', toggleImmersive)
/** Back to reading (a page was turned, reading help switched on): uncover the text. */
function hideBars() { if (readerSheet.hidden) readerView.classList.add('immersive') }

// ---------- position readouts ----------
// Only one is visible at a time: the bare page number under the page while the
// bars are hidden, page + percentage beside the slider while they show.

function setReadouts(label, fraction) {
  const pct = `${Math.round((fraction ?? 0) * 100)}%`
  const off = pageNumberMode() === 'off'
  if (off || label?.endsWith('%')) label = null
  const numbers = label?.match(/\d+/g)
  pageFoot.textContent = off ? '' : numbers?.[0] ?? pct
  seekLabel.textContent = label ? `${label} · ${pct}` : pct
  seekLabel.dataset.widest = (label ? `${label.replace(/\d+/, numbers.at(-1))} · ` : '') + '100%'
}

// ---------- page-turning guide ----------
// Shown over the first book opened on a touch device; reopened from the Aa tab.

function openPageGuide() {
  if (!engine) return
  closeSheet()
  // zones sit where the taps really work: mirrored for right-to-left books
  pageGuide.classList.toggle('rtl-book', !!engine.isRTL?.())
  // only the reflowable engine turns pages by swiping
  document.getElementById('guide-swipe').hidden = engine.engineKind !== 'foliate'
  pageGuide.hidden = false
  document.getElementById('guide-close').focus()
}
function closePageGuide() {
  if (pageGuide.hidden) return
  pageGuide.hidden = true
  localStorage.setItem(GUIDE_SEEN, '1')
}
pageGuide.addEventListener('click', closePageGuide) // a tap anywhere dismisses it
document.getElementById('guide-open').addEventListener('click', openPageGuide)

// ---------- keyboard ----------

document.addEventListener('keydown', onReaderKeydown)
function onReaderKeydown(e) {
  if (readerView.hidden || !engine) return
  wakeLock.active() // keys pressed inside the book arrive only here
  if (!pageGuide.hidden) {
    if (e.key === 'Escape') { e.preventDefault(); closePageGuide() }
    return // the guide covers the page: don't turn it underneath
  }
  if (!fileModal.hidden) { // likewise; its buttons get their keys
    if (e.key === 'Escape') { e.preventDefault(); closeFileModal() }
    return
  }
  if (!sayModal.hidden) {
    if (e.key === 'Escape') { e.preventDefault(); closeSayModal() }
    return
  }
  // typing in a field: arrows and spaces belong to it
  if (e.key !== 'Escape' && e.target.closest?.('input:not([type="range"]), select')) return
  if (['ArrowLeft', 'ArrowRight', 'PageUp', 'PageDown', ' '].includes(e.key)) hideBars()
  switch (e.key) {
    // arrows point at a side of the page; the rest mean previous/next
    case 'ArrowLeft': (engine.goLeft ?? engine.prev)(); e.preventDefault(); break
    case 'ArrowRight': (engine.goRight ?? engine.next)(); e.preventDefault(); break
    case 'PageUp': engine.prev(); e.preventDefault(); break
    case 'PageDown': case ' ': engine.next(); e.preventDefault(); break
    case 'Tab': readerView.classList.remove('immersive'); break // controls within reach
    case 'Escape':
      e.preventDefault() // or the browser would report it as a Back as well
      closeTopLayer()
      break
  }
}

// ---------- reader menu sheet ----------

menuBtn.addEventListener('click', () => (readerSheet.hidden ? openSheet() : closeSheet()))
sheetBackdrop.addEventListener('click', closeSheet)

let lastTab = 'toc'
function openSheet(tab = lastTab) {
  readerSheet.hidden = false
  sheetBackdrop.hidden = false
  readerView.classList.remove('immersive')
  selectSheetTab(tab)
}
function closeSheet() {
  readerSheet.hidden = true
  sheetBackdrop.hidden = true
}

function selectSheetTab(tab) {
  lastTab = tab
  for (const b of sheetTabs.querySelectorAll('button'))
    b.classList.toggle('active', b.dataset.tab === tab)
  for (const [name, panel] of Object.entries(SHEET_PANELS))
    panel.hidden = name !== tab
  if (tab === 'toc') { updateGoto(true); showTocPages(); scrollToCurrentChapter() }
  if (tab === 'quotes') renderQuotes()
  if (tab === 'settings') fillVoices()
  if (tab === 'bookmarks') renderBookmarks()
}

sheetTabs.addEventListener('click', e => {
  const btn = e.target.closest('button[data-tab]')
  if (!btn) return
  selectSheetTab(btn.dataset.tab)
})

// ---------- go to page ----------
// Counts in what the position readout shows: pages, or percent when the book
// has no page numbers (plain text, numbers off, pages not counted yet).

let gotoShown = { value: '', pages: false } // as filled in, before any typing
function updateGoto(reset = false) {
  if (!engine || SHEET_PANELS.toc.hidden || readerSheet.hidden) return
  if (!reset && gotoInput.value !== gotoShown.value) return // being typed in
  const pages = pageNumberMode() === 'off' ? null : engine.getPages?.()
  gotoShown = { value: String(pages?.page ?? Math.round(lastFraction * 100)), pages: !!pages }
  gotoLabel.textContent = pages ? t('go_to_page') : t('go_to')
  gotoTotal.textContent = pages ? `/ ${pages.total}` : '%'
  gotoInput.value = gotoShown.value
  if (document.activeElement === gotoInput) gotoInput.select()
}
gotoInput.addEventListener('focus', () => gotoInput.select())
gotoForm.addEventListener('submit', e => {
  e.preventDefault()
  const text = gotoInput.value.trim()
  if (!/^\d+$/.test(text)) return updateGoto(true)
  if (text !== gotoShown.value) {
    if (gotoShown.pages) engine?.goToPage(+text)
    else engine?.goToFraction(Math.min(+text, 100) / 100)
  }
  closeSheet()
})
seekLabel.addEventListener('click', () => {
  openSheet('toc')
  gotoInput.focus()
})

// ---------- full-text search (reflowable formats) ----------

searchForm.addEventListener('submit', e => {
  e.preventDefault()
  const query = searchInput.value.trim()
  if (!query || !engine?.search) return
  runSearch(query)
})

async function runSearch(query) {
  if (searchActive) return
  searchActive = true
  searchResults.replaceChildren()
  searchStatus.hidden = false
  searchStatus.textContent = t('searching')
  let total = 0
  try {
    for await (const result of engine.search(query)) {
      if (result === 'done') break
      if (result.progress != null) {
        searchStatus.textContent = `${t('searching')} ${Math.round(result.progress * 100)}%`
        continue
      }
      if (result.subitems?.length) {
        total += result.subitems.length
        searchResults.append(makeSearchSection(result.label, result.subitems))
      }
    }
    searchStatus.textContent = total
      ? tf('results_for', total, query)
      : tf('no_results', query)
  } catch (e) {
    console.error('everyread: search failed', e)
    searchStatus.textContent = t('search_failed')
  } finally {
    searchActive = false
  }
}

function makeSearchSection(label, subitems) {
  const wrap = document.createElement('div')
  wrap.className = 'search-section'
  const h = document.createElement('h4')
  h.dir = 'auto'
  h.textContent = label || '§'
  wrap.append(h)
  for (const item of subitems) {
    const { cfi, excerpt } = item
    const row = document.createElement('button')
    row.className = 'search-result'
    row.dir = 'auto'
    const pre = document.createElement('span')
    pre.textContent = excerpt.pre
    const match = document.createElement('mark')
    match.textContent = excerpt.match
    const post = document.createElement('span')
    post.textContent = excerpt.post
    row.append(pre, match, post)
    row.addEventListener('click', () => {
      engine.selectMatch(item.cfi ?? item)
      closeSheet()
    })
    wrap.append(row)
  }
  return wrap
}

// ---------- quotes & highlights ----------

function hideSelectionBar() { selectionBar.hidden = true }

selDismissBtn.addEventListener('click', () => {
  hideSelectionBar()
  try { engine?.deselect?.() } catch { /* noop */ }
})

async function saveSelection(kind) {
  if (!currentSelection) return
  const { text, cfi } = currentSelection
  const note = kind === 'quote'
    ? (prompt(t('quote_note_prompt')) ?? '')
    : ''
  const color = kind === 'quote' ? QUOTE_COLOR : HIGHLIGHT_COLOR
  const rec = await db.addAnnotation({
    bookId: activeBookId, cfi, kind, text, note, color,
  })
  savedAnnotations.push(rec)
  engine.addAnnotation(rec)
  hideSelectionBar()
  try { engine?.deselect?.() } catch { /* noop */ }
  if (SHEET_PANELS.quotes.hidden === false) renderQuotes()
}

selHighlightBtn.addEventListener('click', () => saveSelection('highlight'))
selQuoteBtn.addEventListener('click', () => saveSelection('quote'))

// ---------- dictionary lookup (English, free api.dictionaryapi.dev) ----------
const DICT_API = 'https://api.dictionaryapi.dev/api/v2/entries/en/'

dictCloseBtn.addEventListener('click', closeDictPop)
dictPop.addEventListener('click', e => { if (e.target === dictPop) closeDictPop() })
function closeDictPop() { dictPop.hidden = true }

selLookupBtn.addEventListener('click', async () => {
  if (!currentSelection) return
  const word = currentSelection.text.trim().toLowerCase()
  // keep the selection + bar alive: the popup overlays them, and the user
  // may still want to highlight the word after reading the definition
  dictBody.replaceChildren()
  dictBody.append(el('p', { class: 'dict-status' }, tf('looking_up', word)))
  dictPop.hidden = false
  try {
    const res = await fetch(DICT_API + encodeURIComponent(word))
    if (res.status === 404) {
      // the free dictionary is English-only — 404 means "not an English word",
      // not a connectivity problem
      dictBody.replaceChildren(el('p', { class: 'dict-error' },
        tf('not_english', word)))
      return
    }
    if (!res.ok) throw new Error(String(res.status))
    const entries = await res.json()
    renderDictEntry(word, entries?.[0])
  } catch {
    dictBody.replaceChildren(el('p', { class: 'dict-error' },
      t('dict_offline')))
  }
})

function renderDictEntry(word, entry) {
  if (!entry) {
    dictBody.replaceChildren(el('p', { class: 'dict-error' }, tf('no_definition', word)))
    return
  }
  // English content, whatever the UI direction
  const out = el('div', { dir: 'ltr', lang: 'en' })
  dictBody.replaceChildren(out)
  const head = el('div', { class: 'dict-head' })
  const h = el('h3', {}, entry.word ?? word)
  head.append(h)
  if (entry.phonetic) head.append(el('span', { class: 'dict-phonetic' }, entry.phonetic))
  out.append(head)
  for (const m of (entry.meanings ?? []).slice(0, 4)) {
    out.append(el('h4', { class: 'dict-pos' }, m.partOfSpeech ?? ''))
    const ol = el('ol', { class: 'dict-defs' })
    for (const d of (m.definitions ?? []).slice(0, 3)) {
      const li = el('li', {}, d.definition ?? '')
      if (d.example) li.append(el('p', { class: 'dict-example' }, '“' + d.example + '”'))
      ol.append(li)
    }
    out.append(ol)
  }
}

// ---------- translation of a selection (translate.js decides who translates) ----------
const langName = code => TRANSLATE_LANGS.includes(code) ? t('lang_' + code) : code
const bookLang = () => baseLang(engine?.getLanguage?.())
function fillTranslateTargets() {
  translateTargetSel.replaceChildren(...TRANSLATE_LANGS.map(c => new Option(langName(c), c)))
  translateTargetSel.value = translateTarget()
}
function chooseTarget(code) {
  setTranslateTarget(code)
  translateTargetSel.value = code
  applyHelp({ byReader: true })
}
translateTargetSel.addEventListener('change', () => chooseTarget(translateTargetSel.value))

const translateProblem = (e, tgt) =>
  e.kind === 'limit' ? t('help_limit')
    : e.kind === 'same' ? tf('translate_same_lang', langName(tgt))
      : e.kind === 'offline' ? t('translate_failed') : t('help_failed')

selTranslateBtn.addEventListener('click', () => {
  if (!currentSelection) return
  const text = currentSelection.text.trim().slice(0, 300)
  if (!text) return
  const bookId = activeBookId, bookTag = engine?.getLanguage?.()
  const result = el('div', { 'aria-live': 'polite' })
  let latest = 0 // a slow reply must not replace that of a language picked later
  const run = async () => {
    const request = ++latest
    const tgt = translateTarget()
    result.replaceChildren(el('p', { class: 'dict-status' }, t('translating')))
    try {
      const { out, src, via } = await translate(text,
        { src: await sourceOf(text, bookTag, tgt), tgt, bookId })
      if (request === latest) renderTranslation(result, text, out, src, tgt, via === 'online')
    } catch (e) {
      if (request === latest)
        result.replaceChildren(el('p', { class: 'dict-error' }, translateProblem(e, tgt)))
    }
  }
  const picker = el('select')
  picker.append(...TRANSLATE_LANGS.map(c => new Option(langName(c), c)))
  picker.value = translateTarget()
  picker.addEventListener('change', () => { chooseTarget(picker.value); run() })
  // keep the selection alive, like Look up — the popup overlays the bar
  dictBody.replaceChildren(result,
    el('label', { class: 'translate-into' }, t('translate_into'), picker))
  dictPop.hidden = false
  run()
})

// ---------- reading help: translations inside the page ----------
const helpBtn = document.getElementById('help-btn')
const helpModeRow = document.getElementById('help-mode-row')
const helpStatus = document.getElementById('help-status')
const HELP_KEY = 'everyread-help', HELP_LAST_KEY = 'everyread-help-last'
const HELP_MODES = ['off', 'tap', 'all']
const helpChoice = () => {
  const m = localStorage.getItem(HELP_KEY)
  return HELP_MODES.includes(m) ? m : 'off'
}
let helpMode = 'off' // what this book really uses; the choice may not fit it
let helpRun = 0

/** Bring the open book in line with the chosen mode and language.
 *  byReader: called straight from a tap — may download, and explains itself. */
async function applyHelp({ byReader = false } = {}) {
  const run = ++helpRun
  const book = engine
  const stale = () => run !== helpRun || engine !== book
  if (!book?.canHelp) { helpMode = 'off'; showHelp(); return }
  const src = bookLang(), tgt = translateTarget()
  let mode = helpChoice(), status = 'same'
  if (src === tgt) {
    if (byReader && mode !== 'off') showAppToast(tf('help_same_language', langName(src)))
    mode = 'off'
  } else {
    status = await deviceStatus(src, tgt)
    if (stale()) return
    if (status === 'download' && mode !== 'off' && byReader) {
      const progress = p => {
        if (!stale()) helpStatus.textContent = tf('help_downloading', Math.round(p * 100))
      }
      progress(0)
      showAppToast(tf('help_downloading', 0))
      status = await prepareDevice(src, tgt, progress).then(() => 'ready', e => {
        console.warn('everyread: could not get the built-in translator', e)
        return 'none'
      })
      if (stale()) return
    }
    // the language pack is gone and only a tap may fetch it: wait for one,
    // rather than quietly sending sentences online
    if (status === 'download') mode = 'off'
    if (mode === 'all' && status !== 'ready') mode = 'tap' // never whole pages online
  }
  helpMode = mode
  showHelp(status)
  await book.setReadingHelp({ mode, src, tgt })
  if (byReader && mode === 'tap' && !stale()) showAppToast(t('help_tap_hint'))
}

let helpShownStatus = 'none'
function showHelp(status = helpShownStatus) {
  helpShownStatus = status
  document.getElementById('help-row').hidden = helpBtn.hidden = !engine?.canHelp
  helpBtn.classList.toggle('active', helpMode !== 'off')
  readerView.classList.toggle('help-tap', helpMode === 'tap')
  helpBtn.setAttribute('aria-pressed', String(helpMode !== 'off'))
  for (const b of helpModeRow.children) {
    b.classList.toggle('active', b.dataset.help === helpMode)
    b.disabled = b.dataset.help === 'all' && status === 'none'
  }
  helpStatus.textContent = status === 'same' ? tf('help_same_language', langName(bookLang()))
    : status === 'ready' ? t('help_on_device')
      : status === 'download' ? t('help_needs_download') : t('help_online')
  // in Tap mode the middle of the page translates; the strip above it shows the bars
  const tapping = helpMode === 'tap'
  document.getElementById('guide-center-label').textContent = tapping ? t('help_center') : t('guide_center')
  document.getElementById('guide-help').hidden = !tapping
  document.getElementById('bars-hint').textContent = tapping ? t('help_bars_hint') : t('immersive_hint')
}
function chooseHelp(mode) {
  localStorage.setItem(HELP_KEY, mode)
  if (mode !== 'off') localStorage.setItem(HELP_LAST_KEY, mode)
  return applyHelp({ byReader: true })
}
helpModeRow.addEventListener('click', e => {
  const btn = e.target.closest('button[data-help]')
  if (btn) chooseHelp(btn.dataset.help)
})
helpBtn.addEventListener('click', () => {
  // nothing to translate into yet: take the reader to that setting
  if (bookLang() === translateTarget()) openSheet('settings')
  chooseHelp(helpMode !== 'off' ? 'off'
    : localStorage.getItem(HELP_LAST_KEY) === 'all' ? 'all' : 'tap')
  if (helpChoice() !== 'off') hideBars()
})

// points in the reading direction of the UI
const uiArrow = () => LANGUAGES[uiLang()].dir === 'rtl' ? '←' : '→'

function renderTranslation(box, source, out, src, tgt, online) {
  const pair = [src && langName(src), langName(tgt)].filter(Boolean) // src: null = not known
  box.replaceChildren(
    el('div', { class: 'dict-pos' }, pair.join(` ${uiArrow()} `)),
    el('p', { class: 'translate-source', dir: 'auto' }, source),
    el('p', { class: 'translate-result', dir: 'auto' }, out))
  if (online) box.append(el('p', { class: 'dict-note' }, t('translate_note')))
}

// ---------- footnotes (reflowable): inline popup near the reference ----------
function showFootnotePop({ view, anchor }) {
  // the view was placed in #footnote-body before it loaded — only reveal it
  view.style.display = '' // was hidden while the fragment loaded
  footnotePop.hidden = false
  footnotePop.hidden = false
  const card = footnotePop.querySelector('.footnote-card')
  const vw = innerWidth, vh = innerHeight
  const w = Math.min(320, vw - 24)
  card.style.width = `${w}px`
  let x = anchor ? anchor.x : (vw - w) / 2
  let y = anchor ? anchor.y + 6 : vh / 3
  x = Math.max(8, Math.min(x, vw - w - 8))
  y = Math.max(8, Math.min(y, vh - 190))
  card.style.left = `${x}px`
  card.style.top = `${y}px`
}
document.getElementById('footnote-close').addEventListener('click', closeFootnotePop)
footnotePop.addEventListener('click', e => { if (e.target === footnotePop) closeFootnotePop() })
function closeFootnotePop() {
  footnotePop.hidden = true
  for (const old of footnoteBody.querySelectorAll('foliate-view')) {
    try { old.destroy?.() } catch { /* noop */ }
    old.remove()
  }
}

// tiny DOM helper for the popups
function el(tag, attrs = {}, ...children) {
  const node = document.createElement(tag)
  for (const [k, v] of Object.entries(attrs)) {
    if (k === 'class') node.className = v
    else node.setAttribute(k, v)
  }
  for (const c of children) {
    if (c == null) continue
    node.append(typeof c === 'string' ? document.createTextNode(c) : c)
  }
  return node
}

async function renderQuotes() {
  quotesList.replaceChildren()
  if (activeBookId == null) return
  savedAnnotations = await db.listAnnotations(activeBookId).catch(() => [])
  if (!savedAnnotations.length) {
    const p = document.createElement('p')
    p.className = 'hint'
    p.textContent = t('no_quotes_hint')
    quotesList.append(p)
    return
  }
  // export all highlights & quotes as a Markdown file
  const exportBar = document.createElement('div')
  exportBar.className = 'quote-export'
  const count = document.createElement('span')
  count.textContent = tf('n_saved', savedAnnotations.length)
  const btn = document.createElement('button')
  btn.className = 'btn small primary'
  btn.textContent = t('export_md')
  btn.addEventListener('click', exportQuotes)
  exportBar.append(count, btn)
  quotesList.append(exportBar)
  for (const a of savedAnnotations) {
    const row = document.createElement('div')
    row.className = `quote-row ${a.kind}`
    row.dataset.cfi = a.cfi
    const text = document.createElement('p')
    text.className = 'quote-text'
    text.dir = 'auto'
    text.textContent = a.text.length > 140 ? a.text.slice(0, 140) + '…' : a.text
    row.append(text)
    if (a.note) {
      const note = document.createElement('p')
      note.className = 'quote-note'
      note.dir = 'auto'
      note.textContent = a.note
      row.append(note)
    }
    const meta = document.createElement('div')
    meta.className = 'quote-meta'
    const when = document.createElement('span')
    when.textContent = fmtDate(a.createdAt)
    const del = document.createElement('button')
    del.className = 'btn small'
    del.textContent = t('remove')
    del.addEventListener('click', async e => {
      e.stopPropagation()
      engine.deleteAnnotation(a.cfi)
      await db.deleteAnnotation(a.id)
      savedAnnotations = savedAnnotations.filter(x => x.id !== a.id)
      renderQuotes()
    })
    meta.append(when, del)
    row.append(meta)
    row.addEventListener('click', () => {
      engine.goTo(a.cfi)
      closeSheet()
    })
    quotesList.append(row)
  }
}

// ---------- bookmarks (all formats) ----------

bookmarkBtn.addEventListener('click', async () => {
  if (!engine?.getLocation) return
  const existing = bookmarkAtCurrentPosition()
  if (existing) {
    await db.deleteBookmark(existing.id)
    bookmarkRows = bookmarkRows.filter(b => b.id !== existing.id)
  } else {
    const loc = engine.getLocation()
    const rec = await db.addBookmark({
      bookId: activeBookId,
      cfi: loc.cfi ?? null, // reflowable: CFI
      page: loc.page ?? null, // pdf: page number
      fraction: loc.fraction ?? 0, // text: scroll fraction
      // reflowable page numbers change with the font: only PDF pages are lasting names
      label: (loc.page != null && lastLabel) || `${Math.round((loc.fraction ?? lastFraction) * 100)}%`,
    })
    bookmarkRows.push(rec)
  }
  refreshBookmarkIcon()
  if (SHEET_PANELS.bookmarks.hidden === false) renderBookmarks()
})

function bookmarkAtCurrentPosition() {
  if (!engine?.getLocation) return null
  const loc = engine.getLocation()
  if (loc.cfi != null) return bookmarkRows.find(b => b.cfi === loc.cfi) ?? null
  if (loc.page != null) return bookmarkRows.find(b => b.page === loc.page) ?? null
  return bookmarkRows.find(b => Math.abs((b.fraction ?? 0) - (loc.fraction ?? 0)) < 0.005) ?? null
}

function refreshBookmarkIcon() {
  if (!engine?.getLocation) return
  const marked = bookmarkAtCurrentPosition()
  bookmarkBtn.replaceChildren(icon(marked ? 'star-filled' : 'star'))
  bookmarkBtn.classList.toggle('marked', !!marked)
  bookmarkBtn.title = marked ? t('remove_bookmark') : t('bookmark_page')
  bookmarkBtn.setAttribute('aria-label', bookmarkBtn.title)
}

// quotes/highlights of the current book as a Markdown file
function exportQuotes() {
  const title = activeBook?.title ?? 'book'
  const lines = [`# Everyread — highlights & quotes from “${title}”`, '']
  for (const a of savedAnnotations) {
    const when = new Date(a.createdAt).toLocaleDateString()
    if (a.kind === 'quote') {
      lines.push(`> ${a.text}`, '')
      if (a.note) lines.push(`— *${a.note}*`, '')
      lines.push(`*${when}*`, '')
    } else {
      lines.push(`- “${a.text}” — ${when}`)
    }
  }
  const blob = new Blob([lines.join('\n')], { type: 'text/markdown' })
  saveFile(blob, fileName({ title: `everyread-quotes-${title}`, format: 'md' }))
}

async function renderBookmarks() {
  bookmarksList.replaceChildren()
  if (activeBookId == null) return
  bookmarkRows = await db.listBookmarks(activeBookId).catch(() => [])
  if (!bookmarkRows.length) {
    const p = document.createElement('p')
    p.className = 'hint'
    p.textContent = t('no_marks_hint')
    bookmarksList.append(p)
    return
  }
  for (const b of [...bookmarkRows].reverse()) {
    const row = document.createElement('div')
    row.className = 'bookmark-row'
    row.dataset.id = b.id
    const label = document.createElement('span')
    label.dir = 'auto'
    label.textContent = b.label || t('bookmark')
    const del = document.createElement('button')
    del.className = 'btn small'
    del.textContent = t('remove')
    del.addEventListener('click', async e => {
      e.stopPropagation()
      await db.deleteBookmark(b.id)
      bookmarkRows = bookmarkRows.filter(x => x.id !== b.id)
      renderBookmarks()
      refreshBookmarkIcon()
    })
    row.append(label, del)
    row.addEventListener('click', () => {
      if (b.cfi) engine.goTo(b.cfi)
      else if (b.page != null) engine.goTo(b.page)
      else engine.goToFraction(b.fraction ?? 0)
      closeSheet()
    })
    bookmarksList.append(row)
  }
}

// ---------- read aloud (TTS, reflowable formats) ----------

let ttsPlaying = false
// Every start and stop begins a new run. A cancelled utterance reports its end
// late, maybe after the next start: callbacks of an older run do nothing.
let ttsRun = 0
let utterance = null // kept: Chrome may drop an unreferenced one before 'end'

function updateListenBtn() {
  listenBtn.replaceChildren(icon(ttsPlaying ? 'pause' : 'play'))
  listenBtn.classList.toggle('playing', ttsPlaying)
  listenBtn.title = ttsPlaying ? t('stop_reading') : t('read_aloud')
  listenBtn.setAttribute('aria-label', listenBtn.title)
}

listenBtn.addEventListener('click', () => (ttsPlaying ? stopTTS() : startTTS()))

function stopTTS() {
  ttsPlaying = false
  ttsRun++
  utterance = null
  updateListenBtn()
  engine?.clearSpoken?.()
  try { speechSynthesis?.cancel?.() } catch { /* noop */ }
}

// Speak from the current page onward, then follow into the next chapters until
// stopped. After a pause on the same page: from the interrupted sentence.
async function startTTS() {
  if (!engine?.initTTS) return
  if (!('speechSynthesis' in window)) {
    alert(t('no_tts'))
    return
  }
  const run = ++ttsRun
  ttsPlaying = true
  updateListenBtn()
  try {
    await Promise.all([engine.initTTS(), voicesReady()])
    if (run === ttsRun) speakBlocks(engine.speakFromPage(), run)
  } catch (e) {
    console.error('everyread: TTS failed', e)
    if (run === ttsRun) stopTTS()
  }
}

// tts.js yields SSML per block: <speak>…<mark name="n"/>…</speak>, with a mark
// before each sentence. Split on marks so each utterance highlights its text
// while spoken.
function parseSSML(ssml) {
  const doc = new DOMParser().parseFromString(ssml, 'application/xml')
  if (doc.querySelector('parsererror')) return []
  const segments = []
  let current = { mark: null, text: '' }
  const walk = node => {
    for (const child of node.childNodes) {
      if (child.nodeType === 3 || child.nodeType === 4) { current.text += child.nodeValue; continue }
      if (child.localName === 'mark') {
        if (current.text.trim()) segments.push(current)
        current = { mark: child.getAttribute('name'), text: '' }
        continue
      }
      walk(child)
      if (child.localName === 'break') current.text += ' '
    }
  }
  walk(doc.documentElement)
  if (current.text.trim()) segments.push(current)
  return segments
}

// Browsers may load the list of voices only when it is first asked for.
async function voicesReady() {
  for (let i = 0; i < 10 && !speechSynthesis.getVoices?.().length; i++)
    await new Promise(r => setTimeout(r, 100))
}

// The voice for a language: the same region if there is one, and one on the
// device before an online one. Android writes "he_IL", or "iw" for Hebrew.
const langTag = l => (l ?? '').replaceAll('_', '-').toLowerCase().replace(/^iw\b/, 'he')
const langBase = l => langTag(l).split('-')[0]
const spokenLang = () => engine?.getSpokenLanguage?.() || navigator.language
function voicesFor(lang) {
  const score = v => (v.localService ? 2 : 0) + (langTag(v.lang) === langTag(lang) ? 1 : 0)
  return (globalThis.speechSynthesis?.getVoices?.() ?? [])
    .filter(v => langBase(v.lang) === langBase(lang))
    .sort((a, b) => score(b) - score(a))
}
/** The voice the reader chose for this language, else the best one. */
function pickVoice(lang) {
  const voices = voicesFor(lang), chosen = localStorage.getItem(voiceKey(lang))
  return voices.find(v => v.voiceURI === chosen) ?? voices[0] ?? null
}

const voiceKey = lang => `everyread-voice-${langBase(lang)}`
const voiceSelect = document.getElementById('voice-select')
function fillVoices() {
  const lang = spokenLang(), voices = engine?.initTTS ? voicesFor(lang) : []
  document.getElementById('voice-row').hidden = !voices.length
  if (!voices.length) return
  voiceSelect.replaceChildren(new Option(t('voice_auto'), ''), ...voices.map(v =>
    new Option(v.localService ? v.name : `${v.name} · ${t('voice_online')}`, v.voiceURI)))
  const chosen = localStorage.getItem(voiceKey(lang))
  voiceSelect.value = voices.some(v => v.voiceURI === chosen) ? chosen : ''
  document.getElementById('voice-note').hidden = pickVoice(lang).localService
}
voiceSelect.addEventListener('change', () => {
  const key = voiceKey(spokenLang())
  if (voiceSelect.value) localStorage.setItem(key, voiceSelect.value)
  else localStorage.removeItem(key)
  fillVoices()
  if (ttsPlaying) { stopTTS(); startTTS() } // the same sentence again
})
globalThis.speechSynthesis?.addEventListener?.('voiceschanged', () => {
  if (!SHEET_PANELS.settings.hidden) fillVoices()
})

function tellNoVoice(lang) {
  showAppToast(tf('no_voice', langName(langBase(lang))), 9000)
}

// ---------- how a word is said: the reader's corrections ----------
const sayModal = document.getElementById('say-modal')
const sayWord = document.getElementById('say-word')
const sayInput = document.getElementById('say-as')
const sayRemoveBtn = document.getElementById('say-remove')
let sayKey = null // the correction being changed

selSayBtn.addEventListener('click', () => {
  const word = wordOf(currentSelection?.text ?? '')
  if (!word) return
  stopTTS()
  hideSelectionBar()
  sayKey = findFix(word, wordFixes)
  sayWord.value = sayKey ?? word
  sayInput.value = sayKey ? wordFixes[sayKey] : word
  sayRemoveBtn.hidden = !sayKey
  document.getElementById('say-hint').hidden = langBase(spokenLang()) !== 'he'
  sayModal.hidden = false
  syncBack()
  sayInput.focus()
})
function closeSayModal() {
  stopTTS()
  sayModal.hidden = true
  syncBack()
}
document.getElementById('say-cancel').addEventListener('click', closeSayModal)
sayModal.addEventListener('click', e => { if (e.target === sayModal) closeSayModal() })

document.getElementById('say-listen').addEventListener('click', async () => {
  if (!('speechSynthesis' in window)) return alert(t('no_tts'))
  stopTTS()
  const run = ttsRun
  await voicesReady()
  if (run !== ttsRun) return
  const lang = spokenLang(), voice = pickVoice(lang)
  if (!voice) return tellNoVoice(lang)
  const u = utterance = new SpeechSynthesisUtterance(sayInput.value.trim() || sayWord.value)
  u.lang = lang
  u.voice = voice
  speechSynthesis.speak(u)
})

async function saveWordFix(spoken) {
  const bookId = activeBookId, word = wordOf(sayWord.value)
  if (bookId == null || (spoken && !word)) return
  let fixes = wordFixes
  if (sayKey && (!spoken || sayKey !== word)) fixes = await db.setSayAs(bookId, sayKey, null)
  if (spoken) fixes = await db.setSayAs(bookId, word, spoken)
  if (bookId === activeBookId) wordFixes = fixes
  closeSayModal()
}
document.getElementById('say-form').addEventListener('submit', e => {
  e.preventDefault()
  const spoken = sayInput.value.trim()
  saveWordFix(spoken === sayWord.value.trim() ? '' : spoken)
})
sayRemoveBtn.addEventListener('click', () => saveWordFix(''))

function speakBlocks(ssml, run) {
  if (run !== ttsRun) return
  const segments = parseSSML(ssml ?? '')
  if (!segments.length) return continueTTS(run)
  const tts = engine.getTTS()
  const lang = spokenLang()
  const voice = pickVoice(lang)
  // the browser would take a voice of another language
  if (!voice && speechSynthesis.getVoices?.().length) {
    stopTTS()
    return tellNoVoice(lang)
  }
  let i = 0
  const speakSegment = () => {
    if (run !== ttsRun) return
    const seg = segments[i]
    if (!seg) return continueTTS(run)
    const u = utterance = new SpeechSynthesisUtterance(sayAs(seg.text, wordFixes))
    u.lang = lang
    if (voice) u.voice = voice
    u.onstart = () => {
      if (run !== ttsRun || !seg.mark) return
      try { tts?.setMark(seg.mark) } catch { /* noop */ }
    }
    u.onend = () => { i++; speakSegment() }
    // going on would leaf through the book in silence, e.g. without a voice
    u.onerror = e => {
      if (run !== ttsRun) return
      console.warn('everyread: speech failed', e.error)
      stopTTS()
    }
    try { speechSynthesis.speak(u) } catch { return stopTTS() }
    // headless/browsers with no voices never fire onend — don't hang forever
    if (!speechSynthesis.getVoices?.().length) {
      setTimeout(() => {
        if (run === ttsRun && !speechSynthesis.speaking && !speechSynthesis.pending) stopTTS()
      }, 2500)
    }
  }
  speakSegment()
}

// block list exhausted → next block, crossing sections when needed
async function continueTTS(run) {
  if (run !== ttsRun) return
  try {
    const tts = engine.getTTS()
    const next = tts?.next()
    if (next) return speakBlocks(next, run)
    // End of the chapter. Not a page turn: its last sentence may go on over
    // more pages, and the chapter would start again.
    await engine.nextSection()
    if (run !== ttsRun) return
    await engine.initTTS()
    if (run !== ttsRun) return
    const fresh = engine.getTTS()
    if (!fresh || fresh === tts) return stopTTS() // end of the book
    speakBlocks(fresh.start(), run)
  } catch (e) {
    console.error('everyread: TTS failed', e)
    if (run === ttsRun) stopTTS()
  }
}

// ---------- TOC ----------

async function buildTOC() {
  tocWrap.innerHTML = ''
  tocView = null
  pdfTocRows = []
  if (!engine) return
  try {
    if (engine.engineKind === 'foliate') {
      const toc = engine.getTOC()
      if (!toc?.length) return showTocEmpty()
      const { createTOCView } = await import('./vendor/foliate-js/ui/tree.js')
      tocView = createTOCView(toc, href => {
        engine.goTo(href)
        closeSheet()
      })
      tocView.element.style.overflowY = 'auto'
      tocWrap.append(tocView.element)
      markCurrentChapter()
    } else if (engine.engineKind === 'pdf') {
      const items = await engine.getTOC()
      if (!items.length) return showTocEmpty()
      for (const it of items) {
        const el = document.createElement('a')
        el.className = 'pdf-toc-item'
        el.dir = 'auto'
        el.textContent = it.label
        el.style.paddingInlineStart = `${(it.depth + 1) * 14 + 10}px`
        if (it.page == null) { el.style.color = 'var(--fg-dim)'; el.style.pointerEvents = 'none' }
        else el.addEventListener('click', () => { engine.goTo(it.page); closeSheet() })
        tocWrap.append(el)
        if (it.page != null) pdfTocRows.push({ el, page: it.page })
      }
      markCurrentChapter()
    } else {
      showTocEmpty()
    }
  } catch (e) {
    console.error('everyread: failed to build TOC', e)
    showTocEmpty()
  }
  showTocPages()
}
/** Page numbers beside the entries: book pages only, and only real ones —
 *  none while the pages are being counted, or when numbers are off. */
function showTocPages() {
  if (!engine || SHEET_PANELS.toc.hidden || readerSheet.hidden) return
  const show = (row, page) => {
    let el = row.querySelector('.toc-page')
    if (page == null) return el?.remove()
    if (!el) {
      el = document.createElement('small')
      el.className = 'toc-page'
      row.append(el)
    }
    if (el.textContent !== String(page)) el.textContent = page
  }
  for (const { el, page } of pdfTocRows) show(el, pageNumberMode() === 'off' ? null : page)
  for (const a of tocView?.element.querySelectorAll('a[href]') ?? [])
    show(a, engine.getTOCPage(a.getAttribute('href')))
}
/** Mark the chapter being read. The list may be built after the first position
 *  is known, so the place is remembered. */
function markCurrentChapter(place = tocPlace) {
  tocPlace = place
  try { tocView?.setCurrentHref(place) } catch { /* between sections */ }
  let current = null
  for (const row of pdfTocRows) {
    row.el.removeAttribute('aria-current')
    if (row.page <= place && row.page >= (current?.page ?? 0)) current = row
  }
  current?.el.setAttribute('aria-current', 'page')
}
function scrollToCurrentChapter() {
  const row = tocWrap.querySelector('[aria-current]')
  if (!row) return
  const panel = SHEET_PANELS.toc
  const r = row.getBoundingClientRect(), p = panel.getBoundingClientRect()
  panel.scrollTop += r.top + r.height / 2 - (p.top + p.height / 2)
}
function showTocEmpty() {
  const p = document.createElement('p')
  p.id = 'toc-empty'
  p.textContent = t('no_toc')
  tocWrap.append(p)
}

// ---------- settings ----------

// typography: one choice for all books, remembered
const fontScale = () => {
  const n = parseFloat(localStorage.getItem('everyread-font-scale'))
  return n >= 0.6 && n <= 2.5 ? n : 1
}
function adjustFont(delta) {
  // PDFs zoom instead (returns nothing) — that isn't a text size to remember
  const scale = engine ? engine.adjustFont?.(delta)
    : Math.min(2.5, Math.max(0.6, fontScale() + delta)) // from the library
  if (scale) localStorage.setItem('everyread-font-scale', String(scale))
  showTypography()
}
fontDec.addEventListener('click', () => adjustFont(-0.15))
fontInc.addEventListener('click', () => adjustFont(0.15))

const fontSelect = document.getElementById('font-select')
for (const { id, name } of FONTS) fontSelect.append(new Option(name, id))
const fontId = () => {
  const id = localStorage.getItem('everyread-font')
  return FONTS.some(f => f.id === id) ? id : ''
}
/** The chosen font, or null for the book's own (also when it can't load). */
async function readingFont() {
  try {
    return fontId() ? await loadFont(fontId()) : null
  } catch (e) {
    console.error('everyread: could not load the reading font', e)
    return null
  }
}

const LINE_MIN = 1.2, LINE_MAX = 2.4
const lineReset = document.getElementById('line-reset')
const lineHeight = () => { // null = default
  const n = parseFloat(localStorage.getItem('everyread-line-height'))
  return n >= LINE_MIN && n <= LINE_MAX ? n : null
}
function stepLineHeight(dir) {
  // whole tenths; from the default, on to the next tenth in that direction
  const tenths = Math.round((lineHeight() ?? engine?.defaultLineHeight ?? 1.55) * 100) / 10
  const next = (dir > 0 ? Math.floor(tenths) + 1 : Math.ceil(tenths) - 1) / 10
  localStorage.setItem('everyread-line-height', String(Math.min(LINE_MAX, Math.max(LINE_MIN, next))))
  applyTypography()
}
document.getElementById('line-dec').addEventListener('click', () => stepLineHeight(-1))
document.getElementById('line-inc').addEventListener('click', () => stepLineHeight(1))
lineReset.addEventListener('click', () => {
  localStorage.removeItem('everyread-line-height')
  applyTypography()
})
fontSelect.addEventListener('change', () => {
  localStorage.setItem('everyread-font', fontSelect.value)
  applyTypography()
})

async function applyTypography() {
  showTypography()
  const id = fontId()
  const font = await readingFont()
  if (id === fontId()) engine?.setTypography?.({ font, lineHeight: lineHeight() })
}
function showTypography() {
  fontSelect.value = fontId()
  document.getElementById('font-scale').textContent = `${Math.round(fontScale() * 100)}%`
  lineReset.textContent = lineHeight()?.toFixed(1) ?? t('line_default')
  // PDFs, comics and fixed-layout books have no text to restyle
  for (const id of ['font-row', 'line-row'])
    document.getElementById(id).hidden = !!engine && !engine.canSetTypography
}

// ---------- settings & help window (library) ----------
// The controls exist once: they live in the reader's Aa tab and move into this
// window while it is open. Rows about the open book (.book-only) don't show here.
const settingsModal = document.getElementById('settings-modal')
const settingsRows = document.getElementById('settings-rows')

document.getElementById('settings-btn').addEventListener('click', () => {
  document.getElementById('settings-slot').append(settingsRows)
  showTypography() // the last book may have been one without these rows
  settingsModal.hidden = false
  settingsModal.firstElementChild.scrollTop = 0
  syncBack()
})
function putSettingsBack() {
  settingsModal.hidden = true
  SHEET_PANELS.settings.append(settingsRows)
}
function closeSettings() {
  putSettingsBack()
  syncBack()
}
document.getElementById('settings-close').addEventListener('click', closeSettings)
settingsModal.addEventListener('click', e => { if (e.target === settingsModal) closeSettings() })
document.getElementById('settings-sync-row').hidden = !isPremium()
document.getElementById('settings-sync').addEventListener('click', () => {
  putSettingsBack()
  openSyncModal()
})

// ---------- visit counter (only in builds that have one) ----------
const countToggle = document.getElementById('count-toggle')
for (const id of ['count-row', 'about-count']) document.getElementById(id).hidden = !googleConfig.getCounterCode()
countToggle.addEventListener('click', () => {
  setCountsVisits(!countsVisits())
  updateCountToggle()
})
function updateCountToggle() {
  countToggle.textContent = countsVisits() ? t('on') : t('off')
  countToggle.classList.toggle('active', countsVisits())
}

// ---------- progress slider ----------

let seekTimer = null
slider.addEventListener('pointerdown', () => { sliderDragging = true })
slider.addEventListener('pointerup', () => { sliderDragging = false })
slider.addEventListener('input', () => {
  clearTimeout(seekTimer)
  seekTimer = setTimeout(() => {
    engine?.goToFraction?.(slider.value / 1000)
  }, 120)
})

// ---------- Drive sync (premium preview) ----------
const syncBtn = document.getElementById('sync-btn')
const syncModal = document.getElementById('sync-modal')
const syncCloseBtn = document.getElementById('sync-close')
const syncSignedOut = document.getElementById('sync-signed-out')
const syncSignedIn = document.getElementById('sync-signed-in')
const syncSigninBtn = document.getElementById('sync-signin')
const syncSignoutBtn = document.getElementById('sync-signout')
const syncBackupBtn = document.getElementById('sync-backup')
const syncRestoreBtn = document.getElementById('sync-restore')
const syncEmailEl = document.getElementById('sync-email')
const syncStatusEl = document.getElementById('sync-status')
const syncLastEl = document.getElementById('sync-last')

function openSyncModal() {
  syncModal.hidden = false
  preloadGis()
  syncBack()
  refreshSyncUI()
}
syncBtn.addEventListener('click', openSyncModal)
function closeSyncModal() {
  syncModal.hidden = true
  syncBack()
  refreshSyncPill() // "Back up now" may have renewed the sign-in
}
syncCloseBtn.addEventListener('click', closeSyncModal)
syncModal.addEventListener('click', e => { if (e.target === syncModal) closeSyncModal() })

function refreshSyncUI() {
  const { isGoogleConfigured } = googleConfig
  const email = localStorage.getItem('everyread-drive-email')
  const signedIn = !!email
  syncSignedOut.hidden = signedIn
  syncSignedIn.hidden = !signedIn
  if (signedIn) syncEmailEl.textContent = email
  syncStatusEl.textContent = ''
  if (!isGoogleConfigured()) {
    syncStatusEl.textContent =
      t('sync_preview_note')
  }
  refreshLastSync()
}

syncSigninBtn.addEventListener('click', async () => {
  syncStatusEl.textContent = t('signing_in')
  try {
    await ensureToken()
    const email = await getUserEmail()
    localStorage.setItem('everyread-drive-email', email ?? t('signed_in'))
    refreshSyncUI()
    refreshSyncPill()
  } catch (e) {
    syncStatusEl.textContent = tf('sign_in_failed', e?.message ?? e)
  }
})

syncSignoutBtn.addEventListener('click', () => {
  localStorage.removeItem('everyread-drive-email')
  forgetToken()
  refreshSyncUI()
  refreshSyncPill()
})

syncBackupBtn.addEventListener('click', async () => {
  try {
    syncStatusEl.textContent = t('backing_up')
    await ensureToken() // right after the tap, so Google may open its window
    const n = await backupToDrive({
      onProgress: p => { syncStatusEl.textContent =
        tf('backing_up_n', p.done, p.total, p.label) },
    })
    syncStatusEl.textContent = tf('backed_up', n)
    refreshLastSync()
  } catch (e) {
    syncStatusEl.textContent = tf('backup_failed', e?.message ?? e)
  }
})

syncRestoreBtn.addEventListener('click', async () => {
  try {
    syncStatusEl.textContent = t('reading_backup')
    await ensureToken()
    const n = await restoreFromDrive({
      onProgress: p => { syncStatusEl.textContent =
        tf('downloading_n', p.done, p.total, p.label) },
    })
    await render()
    syncStatusEl.textContent = tf('restored', n)
    refreshLastSync()
  } catch (e) {
    syncStatusEl.textContent = tf('restore_failed', e?.message ?? e)
  }
})

function refreshLastSync() {
  const last = localStorage.getItem('everyread-last-sync')
  syncLastEl.textContent = last ? tf('last_sync', fmtDateTime(+last)) : ''
}

// ---------- automatic sync ----------
// While signed in: send on closing a book or leaving the app, fetch on coming
// back to it. A Google sign-in lasts an hour and only a tap may open its window,
// so without a valid one a "Tap to sync" button is offered instead.
const syncPill = document.getElementById('sync-pill')
const syncPillGo = document.getElementById('sync-pill-go')
let syncing = false, syncAgain = false
let pillDismissed = false

const driveSignedIn = () => isPremium() && googleConfig.isGoogleConfigured()
  && !!localStorage.getItem('everyread-drive-email')

function refreshSyncPill() {
  syncPill.hidden = !driveSignedIn() || hasToken() || pillDismissed
  if (!syncPill.hidden) preloadGis()
}

/** Another device got further in the open book: go there. False when the book
 *  is just opening or closing; both end with a sync of their own. */
async function followOpenBook(id, st) {
  await writeStateNow()
  if (activeBookId !== id || !engine || closing) return false
  if (!isFurther(st, { fraction: lastFraction, updatedAt: movedAt })) return true
  const at = st.updatedAt ?? 0
  jumping = true
  try {
    movedAt = at
    if (st.locator?.cfi) await engine.goTo(st.locator.cfi)
    else if (st.page != null) await engine.goTo(st.page)
    else await engine.goToFraction(st.fraction ?? 0)
    await new Promise(r => setTimeout(r, 300)) // its position report
  } finally { jumping = false }
  showAppToast(t('synced_position'))
  return true
}

async function syncNow({ pull }) {
  if (pull) {
    await pullFromDrive({ isOpen: id => id === openingId, onOpenBook: followOpenBook })
  }
  await writeStateNow()
  await backupToDrive({ auto: true })
  localStorage.setItem('everyread-last-sync', String(Date.now()))
  if (!libraryView.hidden) await render()
  if (!syncModal.hidden) refreshLastSync()
}

/** Sync without being asked: quietly, and never opening a window. */
async function autoSync({ pull = true } = {}) {
  if (!driveSignedIn()) return
  if (!hasToken()) return refreshSyncPill()
  if (syncing) { syncAgain = true; return }
  syncing = true
  try { await syncNow({ pull }) }
  catch (e) {
    console.warn('everyread: automatic sync failed, will retry', e)
    refreshSyncPill() // Google may have ended the sign-in
  } finally { syncing = false }
  if (syncAgain) { syncAgain = false; autoSync() }
}

syncPillGo.addEventListener('click', async () => {
  if (syncing) return
  syncing = true
  syncPillGo.textContent = t('syncing')
  try {
    await ensureToken({ spare: true })
    await syncNow({ pull: true })
    showAppToast(t('synced'))
  } catch (e) {
    showAppToast(tf('sync_failed', e?.message ?? e))
  } finally {
    syncing = syncAgain = false
    syncPillGo.textContent = t('tap_to_sync')
    refreshSyncPill()
  }
})
document.getElementById('sync-pill-close').addEventListener('click', () => {
  pillDismissed = true // until the next launch
  refreshSyncPill()
})

// ---------- removing a book (this device, or Drive as well) ----------
const removeModal = document.getElementById('remove-modal')
const removeTitle = document.getElementById('remove-title')
const removeLocalBtn = document.getElementById('remove-local')
const removeBothBtn = document.getElementById('remove-both')
const removeStatus = document.getElementById('remove-status')
let removing = null // the book the window is asking about

async function askRemoveBook(id) {
  const signedIn = googleConfig.isGoogleConfigured() && localStorage.getItem('everyread-drive-email')
  if (!signedIn) {
    if (confirm(t('confirm_remove_book'))) await removeLocally(id)
    return
  }
  const book = await db.getBook(id)
  if (!book) return
  removing = book
  removeTitle.textContent = book.title
  removeStatus.textContent = ''
  removeLocalBtn.disabled = removeBothBtn.disabled = false
  removeModal.hidden = false
  preloadGis()
  syncBack()
}
function closeRemoveModal() {
  removing = null
  removeModal.hidden = true
  syncBack()
}
async function removeLocally(id) {
  await db.deleteBook(id)
  await render()
}
document.getElementById('remove-cancel').addEventListener('click', closeRemoveModal)
removeModal.addEventListener('click', e => { if (e.target === removeModal) closeRemoveModal() })

removeLocalBtn.addEventListener('click', async () => {
  const { id } = removing
  closeRemoveModal()
  await removeLocally(id)
})

// Drive first: if that fails the book is still here, to try again
removeBothBtn.addEventListener('click', async () => {
  const book = removing
  removeLocalBtn.disabled = removeBothBtn.disabled = true
  removeStatus.textContent = t('removing_from_drive')
  try {
    await ensureToken()
    await deleteFromDrive(book.sha256)
    await removeLocally(book.id)
  } catch (e) {
    showAppToast(tf('remove_drive_failed', e?.message ?? e))
  }
  // it may have been closed meanwhile, and be asking about another book
  if (removing === book) closeRemoveModal()
})

// ---------- sharing or downloading a book's file ----------
const fileModal = document.getElementById('file-modal')
const fileTitle = document.getElementById('file-title')
const fileShareBtn = document.getElementById('file-share')
const fileDownloadBtn = document.getElementById('file-download')
const fileStatus = document.getElementById('file-status')
let outgoing = null // the file the window offers
let fileRequest = 0

async function openFileModal(id) {
  const request = ++fileRequest
  const book = await db.getBook(id)
  if (!book) return
  // read it before offering the buttons: browsers only open the share sheet
  // directly after a tap
  const file = await bookFile(book).catch(e => {
    console.error('everyread: could not read the book file', e)
    return null
  })
  if (request !== fileRequest) return
  if (!file) return showAppToast(t('file_missing'))
  outgoing = file
  fileTitle.textContent = book.title
  fileStatus.textContent = ''
  fileShareBtn.hidden = !canShare(file)
  fileDownloadBtn.classList.toggle('primary', fileShareBtn.hidden)
  if (!readerSheet.hidden) closeSheet()
  fileModal.hidden = false
  syncBack()
}
function closeFileModal() {
  outgoing = null
  fileModal.hidden = true
  syncBack()
}
document.getElementById('file-open').addEventListener('click', () => {
  if (activeBookId != null) openFileModal(activeBookId)
})
document.getElementById('file-cancel').addEventListener('click', closeFileModal)
fileModal.addEventListener('click', e => { if (e.target === fileModal) closeFileModal() })

fileDownloadBtn.addEventListener('click', () => {
  saveFile(outgoing, outgoing.name)
  closeFileModal()
})
fileShareBtn.addEventListener('click', async () => {
  const file = outgoing
  fileShareBtn.disabled = true // a second share while one is open is refused
  fileStatus.textContent = ''
  try {
    await navigator.share({ files: [file] })
    if (outgoing === file) closeFileModal()
  } catch (e) {
    // AbortError: the reader closed the share sheet
    if (e?.name !== 'AbortError' && outgoing === file) fileStatus.textContent = t('share_failed')
  } finally { fileShareBtn.disabled = false }
})

// ---------- sharing the app itself ----------
const APP_URL = 'https://moshedo.github.io/everyread/'
const shareAppBtn = document.getElementById('share-app')
shareAppBtn.addEventListener('click', async () => {
  shareAppBtn.disabled = true // a second share while one is open is refused
  try {
    if (navigator.share) {
      try {
        await navigator.share({ title: 'Everyread', text: t('share_app_text'), url: APP_URL })
        return
      } catch (e) {
        if (e?.name === 'AbortError') return // they closed the share sheet
      }
    }
    await navigator.clipboard.writeText(APP_URL)
    showAppToast(t('link_copied'))
  } catch {
    showAppToast(APP_URL) // copying was refused: at least show the link
  } finally { shareAppBtn.disabled = false }
})

// ---------- reading streak display ----------
const statsRow = document.getElementById('stats-streak')
const fmtMinutes = s => {
  const mins = Math.max(1, Math.round(s / 60))
  return mins < 60 ? tf('dur_m', mins) : tf('dur_hm', Math.floor(mins / 60), mins % 60)
}

async function updateStatsRow() {
  if (!statsRow) return
  const days = await db.listStatsDays().catch(() => [])
  if (!days.length) { statsRow.textContent = '—'; return }
  const today = db.dayKey()
  const todaySecs = days.find(d => d.day === today)?.seconds ?? 0
  const streak = db.computeStreak(days)
  statsRow.textContent = todaySecs > 0
    ? `${tf('read_today', fmtMinutes(todaySecs))} · ${tf('day_streak', streak)}`
    : streak > 0 ? tf('day_streak', streak) : '—'
}

// ---------- UI language ----------
const langSelects = [...document.querySelectorAll('select.ui-lang')]
for (const sel of langSelects) {
  sel.append(...Object.entries(LANGUAGES).map(([code, l]) => new Option(l.name, code)))
  sel.addEventListener('change', () => {
    setUiLang(sel.value)
    refreshUiText()
    render()
  })
}

/** Re-apply every shell string: static markup first, then text set from JS. */
function refreshUiText() {
  applyUiLang()
  for (const el of document.querySelectorAll('.app-version'))
    el.textContent = tf('version_n', __APP_VERSION__)
  for (const sel of langSelects) sel.value = uiLang()
  fillTranslateTargets()
  updateAutoResumeToggle()
  updateCountToggle()
  updateListenBtn()
  showTypography()
  showHelp()
  refreshReadingTime?.()
  updateStatsRow().catch(() => {})
  if (!syncModal.hidden) refreshSyncUI()
  if (!engine) return
  engine.refreshLabel?.()
  refreshBookmarkIcon()
  if (!searchActive) searchStatus.hidden = true // finished search: its summary is in the old language
  document.getElementById('toc-empty')?.replaceChildren(t('no_toc'))
  if (!readerSheet.hidden) selectSheetTab(lastTab)
}

// ---------- incoming books: share target + desktop file launches ----------
const SHARE_CACHE = 'everyread-share'

/** Android/desktop share sheet: the service worker stored shared files in
 *  Cache Storage; import them and clean up. Runs at boot. */
async function pickUpSharedFiles() {
  let count = 0
  try {
    const cache = await caches.open(SHARE_CACHE)
    const countRes = await cache.match('shared-count')
    if (!countRes) return
    count = +await countRes.text() || 0
    const metaRes = await cache.match('shared-meta')
    const meta = metaRes ? await metaRes.json() : []
    const files = []
    for (let i = 0; i < count; i++) {
      const res = await cache.match('shared-' + i)
      if (!res) continue
      const blob = await res.blob()
      const m = meta[i] ?? {}
      files.push(new File([blob], m.name || `shared-book-${i + 1}`,
        { type: m.type || blob.type }))
    }
    if (files.length) {
      await importFiles(files, { addedText: n => tf('received_books', n) })
      await render()
    }
    // always clean up, even on partial failures
    for (let i = 0; i < count; i++) await cache.delete('shared-' + i)
    await cache.delete('shared-count')
    await cache.delete('shared-meta')
  } catch { /* cache unavailable — nothing to pick up */ }
  if (location.search.includes('share='))
    history.replaceState(null, '', location.pathname)
}

/** Desktop file handlers (Chrome desktop / ChromeOS): double-clicking a book
 *  file opens the installed app; the OS hands the files over here. */
if ('launchQueue' in window) {
  window.launchQueue.setConsumer(async launchParams => {
    if (!launchParams?.files?.length) return
    const files = []
    for (const handle of launchParams.files) {
      try { files.push(await handle.getFile()) } catch { /* unreadable */ }
    }
    if (files.length) {
      await importFiles(files, { addedText: n => tf('imported_books', n) })
      await render()
    }
  })
}

// ---------- never lose the last page turn ----------
// Progress writes are debounced 400ms; a phone can freeze the app inside
// that window (screen off / app switch). Flush the moment we're hidden or
// unloading, so the saved position is always the one the reader saw last.
async function flushStateNow() {
  // a page still sliding into place counts as turned
  try { await engine?.settle?.() } catch { /* save what we have */ }
  await writeStateNow()
  // turning into the next chapter takes a moment longer: save that too, if
  // the system lets us live long enough
  try { await engine?.turnDone?.() } catch { return }
  await writeStateNow()
}
async function writeStateNow() {
  clearTimeout(saveTimer)
  if (activeBookId == null || !engine) return
  if (readingTickFn) {
    pendingPatch = { ...(pendingPatch ?? {}), readSeconds: readingTickFn(), movedAt }
  }
  if (!pendingPatch) return
  const patch = pendingPatch
  pendingPatch = null
  try { await db.savePosition(activeBookId, patch) }
  catch (e) { console.error('everyread: failed to flush reading state', e) }
}
document.addEventListener('visibilitychange', async () => {
  if (document.visibilityState === 'visible') {
    countVisit() // an installed app can stay open for days
    return autoSync()
  }
  await flushStateNow()
  autoSync({ pull: false }) // the app may be frozen any moment: only send
})
window.addEventListener('pagehide', flushStateNow)
window.addEventListener('online', () => { countVisit(); autoSync() })

// ---------- boot ----------

// ---------- PWA update handling ----------
// A new build installs in the background and then reloads the page by itself
// (registerType 'autoUpdate' in vite.config).
registerSW({
  immediate: true,
  onOfflineReady: () => {},
  onRegisteredSW: async swUrl => {
    // check for new builds hourly, even in a long-lived installed PWA
    if (swUrl) setInterval(() => navigator.serviceWorker?.getRegistration()
      ?.then?.(r => r?.update?.().catch(() => {})), 60 * 60 * 1000)
  },
})

/** Say so when this is another version than last time. */
function noticeUpdate() {
  const before = localStorage.getItem('everyread-version')
  if (before && before !== __APP_VERSION__) showAppToast(t('app_updated'))
  localStorage.setItem('everyread-version', __APP_VERSION__)
}

applyShellTheme()
markActiveThemeButton()
markActivePageMode()
refreshUiText()
noticeUpdate()
countVisit()
db.requestPersistence()
db.repairNames()
  .catch(e => console.error('everyread: repairing book names failed', e))
  .then(render)
syncBtn.hidden = !isPremium() // premium preview: visible to all until licensing lands
pickUpSharedFiles()
// Background upkeep waits until the reader's own book is open: move legacy
// blobs to OPFS, hash pre-hash records so duplicate detection covers them, then
// draw the covers PDFs are missing.
maybeAutoResume()
  .catch(e => console.error('everyread: auto-resume failed', e))
  .then(() => refreshSyncPill())
  .then(() => db.migrateFilesToOpfs())
  .catch(e => console.error('everyread: moving books to OPFS failed', e))
  .then(() => db.removeOrphanFiles())
  .catch(e => console.error('everyread: removing leftover files failed', e))
  .then(() => db.backfillHashes())
  .catch(() => {})
  .then(() => addMissingPdfCovers())
  .catch(e => console.error('everyread: adding PDF covers failed', e))
