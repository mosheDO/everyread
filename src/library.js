// Library view: grid of book cards, import, delete, progress bars,
// search/sort toolbar, a "continue reading" banner and the finished books.

import * as db from './db.js'
import { icon } from './icons.js'
import { t, tf } from './i18n.js'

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

export function initLibrary({ onOpen, onDelete, onFinish, onFile }) {
  openHandler = onOpen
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
    if (del) return onDelete(card.dataset.id)
    if (e.target.closest('.card-file')) return onFile(card.dataset.id)
    if (finish) return onFinish(card.dataset.id, !card.classList.contains('finished'))
    onOpen(card.dataset.id)
  })
}

const REFLOWABLE = ['epub', 'mobi', 'azw3', 'fb2', 'cbz'] // foliate-js formats
const SUPPORTED = [...REFLOWABLE, 'pdf', 'txt', 'md']

/** Import book files (dedup by content hash). `silent` skips the
 *  duplicates toast (used by Drive restore, where skipping is expected). */
export async function importFiles(fileList, { silent = false } = {}) {
  const { createFoliateReader } = await import('./engines/foliate-engine.js')
  const seen = new Set() // hashes within this batch
  const skipped = []
  for (const file of fileList) {
    const ext = (file.name.split('.').pop() || '').toLowerCase()
    const fmt = SUPPORTED.includes(ext) ? ext : null
    if (!fmt) continue
    // duplicate detection: content hash — same bytes are skipped no matter
    // the filename; also catches repeats inside a single multi-file drop
    const sha = await db.sha256(await file.arrayBuffer()).catch(() => null)
    const dup = sha && (seen.has(sha) || await db.findBookByHash(sha).catch(() => null))
    if (dup) { skipped.push(file.name); continue }
    if (sha) seen.add(sha)
    let meta = { format: fmt, sha256: sha }
    let tmp = null
    try {
      // read title/author/cover without fully rendering
      if (REFLOWABLE.includes(fmt)) {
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
      }
    } catch { /* keep filename as title */ }
    finally { tmp?.remove() }
    await db.addBook(file, meta)
  }
  if (skipped.length && !silent) showDupToast(skipped)
}

// transient notice (duplicates, shared/launched imports)
export function showAppToast(msg) {
  const el = document.getElementById('dup-toast')
  el.querySelector('span').textContent = msg
  el.hidden = false
  clearTimeout(el.__hideTimer)
  el.__hideTimer = setTimeout(() => { el.hidden = true }, 4000)
}

// transient notice: duplicates were skipped during import
function showDupToast(skipped) {
  showAppToast(skipped.length === 1
    ? tf('skipped_dup', skipped[0]) : tf('skipped_dups', skipped.length))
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
  const cmp = {
    recent: (a, b) => b.addedAt - a.addedAt,
    title: (a, b) => (a.title ?? '').localeCompare(b.title ?? ''),
    author: (a, b) =>
      (a.author ?? '').localeCompare(b.author ?? '') || (a.title ?? '').localeCompare(b.title ?? ''),
    progress: (a, b) =>
      (states[b.id]?.fraction ?? 0) - (states[a.id]?.fraction ?? 0) || b.addedAt - a.addedAt,
  }[key] ?? ((a, b) => b.addedAt - a.addedAt)
  return [...books].sort(cmp)
}

// ---------- rendering ----------

export async function render() {
  const books = await db.listBooks()
  toolbar.hidden = books.length === 0

  // states for progress bars, sorting and the continue banner
  const states = {}
  for (const b of books) states[b.id] = await db.getState(b.id)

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
      const img = document.createElement('img')
      img.src = URL.createObjectURL(b.cover)
      img.alt = ''
      cover.append(img)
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
    const img = document.createElement('img')
    img.src = URL.createObjectURL(b.cover)
    img.alt = ''
    coverWrap.append(img)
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

  card.append(coverWrap, title, author, track, finish, file, del)
  return card
}

// the continue banner opens the book like a card
continueCard.addEventListener('click', () => {
  if (continueCard.dataset.id) openHandler?.(continueCard.dataset.id)
})
