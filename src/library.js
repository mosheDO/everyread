// Library view: grid of book cards, import, delete, progress bars,
// search/sort toolbar, a "continue reading" banner, the finished books, and
// selecting several books at once.

import * as db from './db.js'
import { icon } from './icons.js'
import { t, tf } from './i18n.js'
import { openHint } from './platform.js'

const grid = document.getElementById('library-grid')
const emptyMsg = document.getElementById('empty-msg')
const fileInput = document.getElementById('file-input')
const dropHint = document.getElementById('drop-hint')
const toolbar = document.getElementById('library-toolbar')
const searchInput = document.getElementById('library-search')
const sortSelect = document.getElementById('library-sort')
const continueCard = document.getElementById('continue-reading')

const FORMAT_COLORS = {
  epub: '#7bb661', mobi: '#5ba3cf', azw3: '#5ba3cf', fb2: '#c78f5a',
  pdf: '#e05b5b', cbz: '#b06fd4', txt: '#8b93a3', md: '#8b93a3',
}

const COLLAPSED = 'everyread-finished-collapsed'

let openHandler = null

/** `onDelete`, `onFinish` and `onFile` get a list of ids; `onSelecting` is called when
 *  selecting starts or ends. */
export function initLibrary({ onOpen, onDelete, onFinish, onFile, onSelecting }) {
  openHandler = onOpen
  initSelection({ onDelete, onFinish, onFile, onSelecting })
  fileInput.addEventListener('change', async () => {
    await importFiles(fileInput.files)
    fileInput.value = ''
    await render()
  })

  document.addEventListener('dragover', e => {
    e.preventDefault()
    dropHint.hidden = false
    dropHint.classList.add('active')
  })
  document.addEventListener('dragleave', e => {
    if (e.relatedTarget === null) { dropHint.hidden = true; dropHint.classList.remove('active') }
  })
  document.addEventListener('drop', async e => {
    e.preventDefault()
    dropHint.hidden = true
    dropHint.classList.remove('active')
    if (e.dataTransfer?.files?.length) {
      await importFiles(e.dataTransfer.files)
      await render()
    }
  })

  grid.addEventListener('click', e => {
    if (e.target.closest('.finished-heading')) {
      localStorage.setItem(COLLAPSED, localStorage.getItem(COLLAPSED) === '1' ? '0' : '1')
      return render()
    }
    const finish = e.target.closest('.card-finish')
    const del = e.target.closest('.card-delete')
    const card = e.target.closest('.book-card')
    if (!card) return
    if (isSelecting()) return toggleSelected(card.dataset.id)
    if (del) return onDelete([card.dataset.id])
    if (e.target.closest('.card-file')) return onFile([card.dataset.id])
    if (finish) return onFinish([card.dataset.id], !card.classList.contains('finished'))
    onOpen(card.dataset.id)
  })
}

const REFLOWABLE = ['epub', 'mobi', 'azw3', 'fb2', 'cbz'] // foliate-js formats
const SUPPORTED = [...REFLOWABLE, 'pdf', 'txt', 'md']

/** Import book files (dedup by content hash); one that fails doesn't stop the
 *  rest. Shows one notice about the files that weren't added. `silent` leaves
 *  duplicates out of it (Drive restore, where skipping is expected);
 *  `addedText(n)` is its first line when books were added. Returns file names:
 *  { added, duplicates, unsupported, failed }, and `full`: no storage left. */
export async function importFiles(fileList, { silent = false, addedText } = {}) {
  const seen = new Set() // hashes within this batch
  const result = { added: [], duplicates: [], unsupported: [], failed: [], full: false }
  for (const file of fileList) {
    const ext = (file.name.split('.').pop() || '').toLowerCase()
    const fmt = SUPPORTED.includes(ext) ? ext : null
    if (!fmt) { result.unsupported.push(file.name); continue }
    // duplicate detection: content hash — same bytes are skipped no matter
    // the filename; also catches repeats inside a single multi-file drop
    let bytes
    try { bytes = await file.arrayBuffer() }
    catch { result.failed.push(file.name); continue } // gone meanwhile, or a folder
    const sha = await db.sha256(bytes).catch(() => null)
    const dup = sha && (seen.has(sha) || await db.findBookByHash(sha).catch(() => null))
    if (dup) { result.duplicates.push(file.name); continue }
    let meta = { format: fmt, sha256: sha }
    let tmp = null
    try {
      // read title/author/cover without fully rendering
      if (REFLOWABLE.includes(fmt)) {
        const { createFoliateReader } = await import('./engines/foliate-engine.js')
        tmp = document.createElement('div')
        tmp.style.display = 'none'
        document.body.append(tmp)
        const r = await createFoliateReader({
          container: tmp, file, locator: null, theme: { bg: '#fff', fg: '#000' },
        })
        meta.title = r.metadata.title || meta.title
        meta.author = r.metadata.author || ''
        try { meta.cover = await r.getCover() } catch { /* some books have no cover */ }
        r.destroy()
      } else if (fmt === 'pdf') {
        const { readPdfInfo } = await import('./engines/pdf-engine.js')
        const info = await readPdfInfo(file)
        meta.title = info.title ?? undefined // else the file name
        meta.author = info.author ?? ''
        meta.cover = info.cover
      }
    } catch { /* keep filename as title */ }
    finally { tmp?.remove() }
    try {
      await db.addBook(file, meta)
      if (sha) seen.add(sha)
      result.added.push(file.name)
    } catch (e) {
      console.error('everyread: could not add a book', e)
      result.failed.push(file.name)
      if (e?.name === 'QuotaExceededError') result.full = true
    }
  }
  showImportNotice(result, { silent, addedText })
  return result
}

const MAX_COVER_TRIES = 2
const idle = () => new Promise(r => globalThis.requestIdleCallback
  ? requestIdleCallback(r, { timeout: 2000 }) : setTimeout(r, 200))

/** Draw covers for the PDFs that have none (added before there were any), one
 *  at a time in the background. Titles stay as the reader knows them. */
export async function addMissingPdfCovers() {
  const run = async () => {
    const missing = (await db.listBooks()).filter(b =>
      b.format === 'pdf' && !b.cover && (b.coverTries ?? 0) < MAX_COVER_TRIES)
    if (!missing.length) return
    const { readPdfInfo } = await import('./engines/pdf-engine.js')
    for (const { id, coverTries = 0 } of missing) {
      await idle()
      try {
        // counted before trying: a PDF that crashes the tab can't do so at
        // every launch
        if (!await db.updateBook(id, { coverTries: coverTries + 1 })) continue
        const file = await db.getFile(id)
        const cover = file && (await readPdfInfo(file)).cover
        if (cover && await db.updateBook(id, { cover })) showCover(id, cover)
      } catch (e) {
        console.warn('everyread: no cover for a PDF', e)
      }
    }
  }
  // one tab at a time; a second tab simply skips
  if (!navigator.locks) return run()
  return navigator.locks.request('everyread-pdf-covers', { ifAvailable: true },
    lock => lock && run())
}

// put a new cover in place, without rebuilding the library under the reader
function showCover(id, cover) {
  for (const card of [...grid.querySelectorAll('.book-card'), continueCard]) {
    if (card.dataset.id === id)
      card.querySelector('.cover-wrap, .continue-cover')?.replaceChildren(coverImage(id, cover))
  }
}

// book id → the object URL of its cover. One for as long as the book is in the
// library: render() runs at every keystroke of a search. A cover never changes.
const coverUrls = new Map()

function coverImage(id, cover) {
  if (!coverUrls.has(id)) coverUrls.set(id, URL.createObjectURL(cover))
  const img = document.createElement('img')
  img.src = coverUrls.get(id)
  img.alt = ''
  return img
}

function forgetCoversExcept(books) {
  const ids = new Set(books.map(b => b.id))
  for (const [id, url] of coverUrls) {
    if (ids.has(id)) continue
    URL.revokeObjectURL(url)
    coverUrls.delete(id)
  }
}

// transient notice (duplicates, shared/launched imports)
export function showAppToast(msg, ms = 4000) {
  const el = document.getElementById('dup-toast')
  el.querySelector('span').textContent = msg
  el.hidden = false
  clearTimeout(el.__hideTimer)
  el.__hideTimer = setTimeout(() => { el.hidden = true }, ms)
}

// what an import did, a line for each kind; nothing when all went well
function showImportNotice({ added, duplicates, unsupported, failed, full }, { silent, addedText }) {
  const about = (names, one, many) => names.length > 1 ? many(names.length)
    : names.length ? one(names[0]) : null
  const lines = [
    added.length && addedText?.(added.length),
    !silent && about(duplicates, name => tf('skipped_dup', name), n => tf('skipped_dups', n)),
    about(unsupported, name => tf('unsupported_file', name), n => tf('unsupported_files', n)),
    about(failed, name => tf('add_failed', name), n => tf('add_failed_n', n)),
    full && t('storage_full'),
  ].filter(Boolean)
  // problems need longer to read
  if (lines.length) showAppToast(lines.join('\n'), unsupported.length || failed.length ? 9000 : 4000)
}

// ---------- selecting several books ----------

const libraryView = document.getElementById('library-view')
const topbar = libraryView.querySelector('.topbar')
const selectBar = document.getElementById('select-bar')
const selectBtn = document.getElementById('select-btn')
const selectClose = document.getElementById('select-close')
const selectAll = document.getElementById('select-all')
const selectFinish = document.getElementById('select-finish')
const selectFile = document.getElementById('select-file')
const selectRemove = document.getElementById('select-remove')

let selected = null // ids of the selected books; null while not selecting
let finishedIds = new Set() // as last drawn
let selectingChanged = null

export const isSelecting = () => !!selected

function initSelection({ onDelete, onFinish, onFile, onSelecting }) {
  selectingChanged = onSelecting
  selectBtn.addEventListener('click', () => {
    selected = new Set()
    showSelection()
    selectClose.focus()
    onSelecting()
  })
  selectClose.addEventListener('click', stopSelecting)
  selectAll.addEventListener('click', () => {
    const ids = shownIds()
    if (allSelected(ids)) for (const id of ids) selected.delete(id)
    else for (const id of ids) selected.add(id)
    showSelection()
  })
  selectFinish.addEventListener('click', async () => {
    const on = !allFinished()
    await onFinish([...selected].filter(id => finishedIds.has(id) !== on), on)
    stopSelecting()
  })
  selectFile.addEventListener('click', () => onFile([...selected]))
  // removed books leave the selection in render(); those that were kept stay in it
  selectRemove.addEventListener('click', () => onDelete([...selected]))
  grid.addEventListener('keydown', e => {
    if (!selected || ![' ', 'Enter'].includes(e.key) || !e.target.matches('.book-card')) return
    e.preventDefault()
    toggleSelected(e.target.dataset.id)
  })
}

export function stopSelecting() {
  if (!selected) return
  selected = null
  showSelection()
  selectBtn.focus()
  selectingChanged()
}

function toggleSelected(id) {
  if (!selected.delete(id)) selected.add(id)
  showSelection()
}

// not those in a folded section, or left out by the search
const shownIds = () => [...grid.querySelectorAll('.book-card')].map(c => c.dataset.id)
const allSelected = ids => ids.length > 0 && ids.every(id => selected.has(id))
const allFinished = () => selected.size > 0 && [...selected].every(id => finishedIds.has(id))

/** Bring the bar and the cards in line with the selection. */
function showSelection() {
  const on = !!selected
  libraryView.classList.toggle('selecting', on)
  topbar.hidden = on
  selectBar.hidden = !on
  selectBtn.hidden = on
  for (const card of grid.querySelectorAll('.book-card')) {
    card.classList.toggle('selected', on && selected.has(card.dataset.id))
    if (on) {
      card.tabIndex = 0
      card.setAttribute('role', 'checkbox')
      card.setAttribute('aria-checked', String(selected.has(card.dataset.id)))
    } else for (const a of ['tabindex', 'role', 'aria-checked']) card.removeAttribute(a)
  }
  if (!on) return
  document.getElementById('select-count').textContent =
    selected.size ? tf('n_selected', selected.size) : t('select_books')
  const ids = shownIds()
  selectAll.title = allSelected(ids) ? t('select_none') : t('select_all')
  selectAll.setAttribute('aria-label', selectAll.title)
  selectAll.querySelector('.long').textContent = selectAll.title
  selectAll.disabled = !ids.length
  selectFinish.disabled = selectFile.disabled = selectRemove.disabled = !selected.size
  selectFinish.title = allFinished() ? t('mark_unfinished') : t('mark_finished')
  selectFinish.setAttribute('aria-label', selectFinish.title)
  selectFinish.querySelector('.long').textContent = selectFinish.title
}

// ---------- toolbar: search + sort ----------

sortSelect.value = localStorage.getItem('everyread-sort') ?? 'recent'
sortSelect.addEventListener('change', () => {
  localStorage.setItem('everyread-sort', sortSelect.value)
  render()
})
searchInput.addEventListener('input', () => render())

function sortBooks(books, states) {
  const key = sortSelect.value
  // opened or added, whichever came last
  const lastUsed = b => Math.max(b.addedAt, states[b.id]?.updatedAt ?? 0)
  const recent = (a, b) => lastUsed(b) - lastUsed(a)
  const cmp = {
    recent,
    title: (a, b) => (a.title ?? '').localeCompare(b.title ?? ''),
    author: (a, b) =>
      (a.author ?? '').localeCompare(b.author ?? '') || (a.title ?? '').localeCompare(b.title ?? ''),
    progress: (a, b) =>
      (states[b.id]?.fraction ?? 0) - (states[a.id]?.fraction ?? 0) || b.addedAt - a.addedAt,
  }[key] ?? recent
  return [...books].sort(cmp)
}

// ---------- rendering ----------

export async function render() {
  const books = await db.listBooks()
  toolbar.hidden = books.length === 0

  // states for progress bars, sorting and the continue banner
  const states = {}
  for (const b of books) states[b.id] = await db.getState(b.id)

  forgetCoversExcept(books)

  // "continue reading": most recently touched unfinished book
  const unfinished = books
    .filter(b => (states[b.id]?.fraction ?? 0) > 0 && !db.isFinished(states[b.id]))
    .sort((a, b) => (states[b.id]?.updatedAt ?? 0) - (states[a.id]?.updatedAt ?? 0))
  const query = searchInput.value.trim().toLowerCase()
  const showContinue = !!unfinished.length && !query && sortSelect.value === 'recent'
  continueCard.hidden = !showContinue
  if (showContinue) {
    const b = unfinished[0]
    const f = states[b.id]?.fraction ?? 0
    continueCard.dataset.id = b.id
    continueCard.replaceChildren()
    const cover = document.createElement('span')
    cover.className = 'continue-cover'
    if (b.cover) {
      cover.append(coverImage(b.id, b.cover))
    } else {
      cover.textContent = (b.title ?? '?')[0]?.toUpperCase() ?? '?'
    }
    const info = document.createElement('span')
    info.className = 'continue-info'
    const name = document.createElement('strong')
    name.dir = 'auto'
    name.textContent = b.title
    const sub = document.createElement('span')
    sub.textContent = `${b.author ? b.author + ' — ' : ''}${Math.round(f * 100)}% · ${t('continue_label')}`
    info.append(name, sub)
    const arrow = document.createElement('span')
    arrow.className = 'continue-arrow'
    arrow.append(icon('forward'))
    continueCard.append(cover, info, arrow)
  }

  // search filter
  const visible = query
    ? books.filter(b =>
        (b.title ?? '').toLowerCase().includes(query) ||
        (b.author ?? '').toLowerCase().includes(query))
    : books
  const sorted = sortBooks(visible, states)

  grid.innerHTML = ''
  grid.classList.toggle('empty', sorted.length === 0)
  if (!sorted.length) {
    if (query) emptyMsg.textContent = t('no_match')
    else emptyMsg.innerHTML = t('empty_library_html')
    grid.append(emptyMsg)
    const hintText = !query && openHint()
    if (hintText) {
      const hint = document.createElement('p')
      hint.id = 'open-hint'
      hint.textContent = hintText
      grid.append(hint)
    }
  }

  const reading = sorted.filter(b => !db.isFinished(states[b.id]))
  const finished = sorted.filter(b => db.isFinished(states[b.id]))
  grid.append(...reading.map(b => bookCard(b, states[b.id])))
  if (finished.length) {
    // a search shows what it finds, folded or not
    const open = !!query || localStorage.getItem(COLLAPSED) !== '1'
    const heading = document.createElement('button')
    heading.className = 'finished-heading'
    heading.textContent = tf('finished_n', finished.length)
    heading.setAttribute('aria-expanded', String(open))
    heading.disabled = !!query
    grid.append(heading)
    if (open) grid.append(...finished.map(b => bookCard(b, states[b.id])))
  }

  finishedIds = new Set(books.filter(b => db.isFinished(states[b.id])).map(b => b.id))
  if (selected) {
    const had = selected.size
    const ids = new Set(books.map(b => b.id))
    for (const id of selected) if (!ids.has(id)) selected.delete(id)
    if (!books.length || (had && !selected.size)) stopSelecting() // all of them were removed
    else showSelection()
  }
}

function bookCard(b, state) {
  const card = document.createElement('div')
  const finished = db.isFinished(state)
  card.className = 'book-card'
  card.classList.toggle('finished', finished)
  card.dataset.id = b.id

  const coverWrap = document.createElement('div')
  coverWrap.className = 'cover-wrap'
  if (b.cover) {
    coverWrap.append(coverImage(b.id, b.cover))
  } else {
    const badge = document.createElement('span')
    badge.className = 'format-badge'
    badge.textContent = b.format
    badge.style.color = FORMAT_COLORS[b.format] ?? 'var(--accent)'
    coverWrap.append(badge)
  }

  const title = document.createElement('div')
  title.className = 'book-title'
  title.dir = 'auto'
  title.textContent = b.title
  const author = document.createElement('div')
  author.className = 'book-author'
  author.dir = 'auto'
  author.textContent = b.author || ''

  const track = document.createElement('div')
  track.className = 'progress-track'
  const fill = document.createElement('div')
  fill.className = 'progress-fill'
  fill.style.width = `${Math.round((state?.fraction ?? 0) * 100)}%`
  track.append(fill)

  const del = document.createElement('button')
  del.className = 'card-delete'
  del.append(icon('close'))
  del.title = t('remove')
  del.setAttribute('aria-label', del.title)

  const finish = document.createElement('button')
  finish.className = 'card-finish'
  finish.append(icon('check'))
  finish.title = finished ? t('mark_unfinished') : t('mark_finished')
  finish.setAttribute('aria-label', finish.title)
  finish.setAttribute('aria-pressed', String(finished))

  const file = document.createElement('button')
  file.className = 'card-file'
  file.append(icon('download'))
  file.title = t('share_or_download')
  file.setAttribute('aria-label', file.title)

  const tick = document.createElement('span') // while selecting
  tick.className = 'card-tick'
  tick.append(icon('check'))

  card.append(coverWrap, title, author, track, finish, file, del, tick)
  return card
}

// the continue banner opens the book like a card
continueCard.addEventListener('click', () => {
  if (continueCard.dataset.id) openHandler?.(continueCard.dataset.id)
})
