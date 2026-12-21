// Everyread — app shell: routing, theming (shell + content), reader menu
// (TOC + settings), progress slider, immersive mode, tap/swipe navigation.

import './styles.css'
import * as db from './db.js'
import { initLibrary, render } from './library.js'

const libraryView = document.getElementById('library-view')
const readerView = document.getElementById('reader-view')
const readerContainer = document.getElementById('reader-container')
const readerTitle = document.getElementById('reader-title')
const readerProgress = document.getElementById('reader-progress')
const backBtn = document.getElementById('back-btn')
const menuBtn = document.getElementById('menu-btn')
const themeSelect = document.getElementById('theme-select')
const themeMeta = document.querySelector('meta[name="theme-color"]')

const sheetBackdrop = document.getElementById('sheet-backdrop')
const readerSheet = document.getElementById('reader-sheet')
const sheetTabs = document.getElementById('sheet-tabs')
const tocWrap = document.getElementById('toc-wrap')
const panelToc = document.getElementById('sheet-tab-toc')
const panelSettings = document.getElementById('sheet-tab-settings')
const fontDec = document.getElementById('font-dec')
const fontInc = document.getElementById('font-inc')
const readerThemeRow = document.getElementById('reader-theme-row')
const slider = document.getElementById('progress-slider')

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
  root.style.colorScheme = themeName() === 'light' ? 'light' : 'dark'
  themeMeta?.setAttribute('content', theme().meta)
}

function applyContentTheme() { engine?.setTheme?.(theme().content) }

themeSelect.value = themeName()
themeSelect.addEventListener('change', () => {
  localStorage.setItem('everyread-theme', themeSelect.value)
  applyShellTheme()
  applyContentTheme()
  markActiveThemeButton()
})
readerThemeRow.addEventListener('click', e => {
  const btn = e.target.closest('button[data-theme]')
  if (!btn) return
  localStorage.setItem('everyread-theme', btn.dataset.theme)
  themeSelect.value = btn.dataset.theme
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
let activeBook = null
let activeBookId = null
let pendingPatch = null
let saveTimer = null
let sliderDragging = false
let tocView = null // foliate TOC tree (has setCurrentHref)

// ---------- library <-> reader ----------

initLibrary({ onOpen: openBook })
backBtn.addEventListener('click', closeBook)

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
  const file = await db.getFile(id)
  if (!book || !file) return
  const state = await db.getState(id)

  libraryView.hidden = true
  readerView.hidden = false
  readerView.classList.remove('immersive')
  readerTitle.textContent = book.title
  readerProgress.textContent = ''
  slider.value = Math.round((state?.fraction ?? 0) * 1000)

  const factory = await pickEngine(file, book.format)

  // progress writes are debounced while reading and flushed on close,
  // so the last position is never lost or delayed
  const persist = patch => {
    pendingPatch = patch
    clearTimeout(saveTimer)
    saveTimer = setTimeout(async () => {
      if (activeBookId != null && pendingPatch) {
        await db.saveState(activeBookId, pendingPatch)
        pendingPatch = null
      }
    }, 400)
  }

  const onPosition = d => {
    readerProgress.textContent = d.label ?? `${Math.round((d.fraction ?? 0) * 100)}%`
    if (!sliderDragging) slider.value = Math.round((d.fraction ?? 0) * 1000)
    if (d.tocHref && tocView?.setCurrentHref) {
      try { tocView.setCurrentHref(d.tocHref) } catch { /* between sections */ }
    }
    persist({ fraction: d.fraction ?? 0, locator: d.locator ?? null, page: d.page ?? null })
  }

  engine = await factory({
    container: readerContainer,
    file,
    theme: theme().content,
    locator: state?.locator ?? null,
    page: state?.page ?? 1,
    fraction: state?.fraction ?? 0,
    onRelocate: onPosition,
    onPage: d => {
      readerProgress.textContent = d.label ?? ''
      if (!sliderDragging) slider.value = Math.round((d.fraction ?? 0) * 1000)
      persist({ fraction: d.fraction ?? 0, page: d.page ?? null, locator: null })
    },
    onProgress: d => {
      readerProgress.textContent = d.label ?? `${Math.round((d.fraction ?? 0) * 100)}%`
      if (!sliderDragging) slider.value = Math.round((d.fraction ?? 0) * 1000)
      persist({ fraction: d.fraction ?? 0 })
    },
    onCenterTap: toggleImmersive,
  })
  activeBook = book
  activeBookId = id
  buildTOC()
}

async function closeBook() {
  closeSheet()
  readerView.classList.remove('immersive')
  // flush any debounced progress write so the card is immediately accurate
  clearTimeout(saveTimer)
  try {
    if (activeBookId != null && pendingPatch) await db.saveState(activeBookId, pendingPatch)
  } catch (e) {
    console.error('everyread: failed to flush reading state', e)
  } finally {
    pendingPatch = null
  }
  try { engine?.destroy?.() } catch { /* noop */ }
  engine = null
  activeBook = null
  activeBookId = null
  tocView = null
  readerContainer.innerHTML = ''
  readerView.hidden = true
  libraryView.hidden = false
  await render() // refresh progress bars
}

// ---------- immersive mode ----------

function toggleImmersive() { readerView.classList.toggle('immersive') }

// ---------- keyboard ----------

document.addEventListener('keydown', e => {
  if (readerView.hidden || !engine) return
  switch (e.key) {
    case 'ArrowLeft': case 'PageUp': engine.prev(); e.preventDefault(); break
    case 'ArrowRight': case 'PageDown': case ' ': engine.next(); e.preventDefault(); break
    case 'Escape':
      if (!readerSheet.hidden) closeSheet()
      else closeBook()
      break
  }
})

// ---------- reader menu sheet ----------

menuBtn.addEventListener('click', () => (readerSheet.hidden ? openSheet() : closeSheet()))
sheetBackdrop.addEventListener('click', closeSheet)

function openSheet() {
  readerSheet.hidden = false
  sheetBackdrop.hidden = false
  readerView.classList.remove('immersive')
}
function closeSheet() {
  readerSheet.hidden = true
  sheetBackdrop.hidden = true
}

sheetTabs.addEventListener('click', e => {
  const btn = e.target.closest('button[data-tab]')
  if (!btn) return
  for (const b of sheetTabs.querySelectorAll('button'))
    b.classList.toggle('active', b === btn)
  panelToc.hidden = btn.dataset.tab !== 'toc'
  panelSettings.hidden = btn.dataset.tab !== 'settings'
})

// ---------- TOC ----------

async function buildTOC() {
  tocWrap.innerHTML = ''
  tocView = null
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
    } else if (engine.engineKind === 'pdf') {
      const items = await engine.getTOC()
      if (!items.length) return showTocEmpty()
      for (const it of items) {
        const el = document.createElement('a')
        el.className = 'pdf-toc-item'
        el.textContent = it.label
        el.style.paddingInlineStart = `${(it.depth + 1) * 14 + 10}px`
        if (it.page == null) { el.style.color = 'var(--fg-dim)'; el.style.pointerEvents = 'none' }
        else el.addEventListener('click', () => { engine.goTo(it.page); closeSheet() })
        tocWrap.append(el)
      }
    } else {
      showTocEmpty()
    }
  } catch (e) {
    console.error('everyread: failed to build TOC', e)
    showTocEmpty()
  }
}
function showTocEmpty() {
  const p = document.createElement('p')
  p.id = 'toc-empty'
  p.textContent = 'No table of contents in this file.'
  tocWrap.append(p)
}

// ---------- settings ----------

fontDec.addEventListener('click', () => engine?.adjustFont?.(-0.15))
fontInc.addEventListener('click', () => engine?.adjustFont?.(0.15))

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

// ---------- boot ----------

applyShellTheme()
markActiveThemeButton()
db.requestPersistence()
render()
