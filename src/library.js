// Library view: grid of book cards, import, delete, progress bars.

import * as db from './db.js'

const grid = document.getElementById('library-grid')
const emptyMsg = document.getElementById('empty-msg')
const fileInput = document.getElementById('file-input')
const dropHint = document.getElementById('drop-hint')

const FORMAT_COLORS = {
  epub: '#7bb661', mobi: '#5ba3cf', azw3: '#5ba3cf', fb2: '#c78f5a',
  pdf: '#e05b5b', cbz: '#b06fd4', txt: '#8b93a3', md: '#8b93a3',
}

export function initLibrary({ onOpen }) {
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
    const del = e.target.closest('.card-delete')
    const card = e.target.closest('.book-card')
    if (!card) return
    if (del) {
      if (confirm('Remove this book from your library?')) {
        db.deleteBook(card.dataset.id).then(render)
      }
      return
    }
    onOpen(card.dataset.id)
  })
}

const REFLOWABLE = ['epub', 'mobi', 'azw3', 'fb2', 'cbz'] // foliate-js formats
const SUPPORTED = [...REFLOWABLE, 'pdf', 'txt', 'md']

export async function importFiles(fileList) {
  const { createFoliateReader } = await import('./engines/foliate-engine.js')
  for (const file of fileList) {
    const ext = (file.name.split('.').pop() || '').toLowerCase()
    const fmt = SUPPORTED.includes(ext) ? ext : null
    if (!fmt) continue
    let meta = { format: fmt }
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
}

export async function render() {
  const books = await db.listBooks()
  grid.innerHTML = ''
  grid.classList.toggle('empty', books.length === 0)
  if (!books.length) { grid.append(emptyMsg) }

  for (const b of books) {
    const state = await db.getState(b.id)
    const card = document.createElement('div')
    card.className = 'book-card'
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
    title.textContent = b.title
    const author = document.createElement('div')
    author.className = 'book-author'
    author.textContent = b.author || ''

    const track = document.createElement('div')
    track.className = 'progress-track'
    const fill = document.createElement('div')
    fill.className = 'progress-fill'
    fill.style.width = `${Math.round((state?.fraction ?? 0) * 100)}%`
    track.append(fill)

    const del = document.createElement('button')
    del.className = 'card-delete'
    del.textContent = '×'
    del.title = 'Remove'

    card.append(coverWrap, title, author, track, del)
    grid.append(card)
  }
}
