// Everyread — app shell: routing between library and reader, engine selection,
// progress persistence, theming, keyboard/tap navigation.

import './styles.css'
import * as db from './db.js'
import { initLibrary, render } from './library.js'

const libraryView = document.getElementById('library-view')
const readerView = document.getElementById('reader-view')
const readerContainer = document.getElementById('reader-container')
const readerTitle = document.getElementById('reader-title')
const readerProgress = document.getElementById('reader-progress')
const backBtn = document.getElementById('back-btn')
const themeSelect = document.getElementById('theme-select')
const zoomIn = document.getElementById('zoom-in')
const zoomOut = document.getElementById('zoom-out')

const THEMES = {
  light: { bg: '#fbf7f0', fg: '#2a2620' },
  sepia: { bg: '#f4e8d0', fg: '#4a3b28' },
  dark:  { bg: '#16191f', fg: '#d6d2c8' },
}

let engine = null
let activeBook = null
let activeBookId = null
let pendingPatch = null
let saveTimer = null

const theme = () => THEMES[localStorage.getItem('everyread-theme') ?? 'dark'] ?? THEMES.dark
themeSelect.value = localStorage.getItem('everyread-theme') ?? 'dark'
themeSelect.addEventListener('change', () => {
  localStorage.setItem('everyread-theme', themeSelect.value)
  engine?.setTheme?.(theme())
})

// ---------- library ↔ reader ----------

initLibrary({ onOpen: openBook })
backBtn.addEventListener('click', closeBook)
zoomIn.addEventListener('click', () => engine?.zoomIn?.())
zoomOut.addEventListener('click', () => engine?.zoomOut?.())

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
  readerTitle.textContent = book.title
  readerProgress.textContent = ''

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

  engine = await factory({
    container: readerContainer,
    file,
    theme: theme(),
    locator: state?.locator ?? null,
    page: state?.page ?? 1,
    fraction: state?.fraction ?? 0,
    onRelocate: d => {
      readerProgress.textContent = d.label ?? `${Math.round((d.fraction ?? 0) * 100)}%`
      persist({ fraction: d.fraction ?? 0, locator: d.locator ?? null, page: d.page ?? null })
    },
    onPage: d => {
      readerProgress.textContent = d.label ?? ''
      persist({ fraction: d.fraction ?? 0, page: d.page ?? null, locator: null })
    },
    onProgress: d => {
      readerProgress.textContent = d.label ?? `${Math.round((d.fraction ?? 0) * 100)}%`
      persist({ fraction: d.fraction ?? 0 })
    },
  })
  activeBook = book
  activeBookId = id
  addTapZones()
}

async function closeBook() {
  removeTapZones()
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
  readerContainer.innerHTML = ''
  readerView.hidden = true
  libraryView.hidden = false
  await render() // refresh progress bars
}

// ---------- navigation ----------

let tapL, tapR
function addTapZones() {
  tapL = document.createElement('div'); tapL.className = 'tap-zone left'
  tapR = document.createElement('div'); tapR.className = 'tap-zone right'
  tapL.addEventListener('click', () => engine?.prev?.())
  tapR.addEventListener('click', () => engine?.next?.())
  readerContainer.append(tapL, tapR)
}
function removeTapZones() { tapL?.remove(); tapR?.remove(); tapL = tapR = null }

document.addEventListener('keydown', e => {
  if (readerView.hidden || !engine) return
  switch (e.key) {
    case 'ArrowLeft': case 'PageUp': engine.prev(); e.preventDefault(); break
    case 'ArrowRight': case 'PageDown': case ' ': engine.next(); e.preventDefault(); break
    case 'Escape': closeBook(); break
  }
})

// ---------- boot ----------

db.requestPersistence()
render()
