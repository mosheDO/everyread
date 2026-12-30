// Everyread — local database (IndexedDB), zero dependencies. Book files live
// in OPFS (filestore.js) where available; the `files` store then only points
// to them: { id, opfs: true, name, type, size }. Otherwise: { id, blob }.
// Nothing here goes online by itself; Drive sync (sync.js), when the reader
// turns it on, copies books and reading state to their own Google Drive.

import * as filestore from './filestore.js'
import { textOf, authorText } from './names.js'

const DB_NAME = 'everyread'
const VERSION = 5

let dbPromise = null

/** SHA-256 of an ArrayBuffer, hex-encoded (Web Crypto). */
export const sha256 = async buf =>
  [...new Uint8Array(await crypto.subtle.digest('SHA-256', buf))]
    .map(b => b.toString(16).padStart(2, '0')).join('')

function openDb() {
  if (dbPromise) return dbPromise
  dbPromise = new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, VERSION)
    req.onupgradeneeded = () => {
      const db = req.result
      if (!db.objectStoreNames.contains('books')) db.createObjectStore('books', { keyPath: 'id' })
      if (!db.objectStoreNames.contains('files')) db.createObjectStore('files', { keyPath: 'id' })
      if (!db.objectStoreNames.contains('state')) db.createObjectStore('state', { keyPath: 'bookId' })
      // v2: quotes/highlights and bookmarks
      if (!db.objectStoreNames.contains('annotations')) {
        const s = db.createObjectStore('annotations', { keyPath: 'id' })
        s.createIndex('bookId', 'bookId')
      }
      if (!db.objectStoreNames.contains('bookmarks')) {
        const s = db.createObjectStore('bookmarks', { keyPath: 'id' })
        s.createIndex('bookId', 'bookId')
      }
      // v3: duplicate detection — content-hash index on books
      const books = req.transaction.objectStore('books')
      if (!books.indexNames.contains('sha256')) books.createIndex('sha256', 'sha256')
      // v4: daily reading-time buckets — streaks & "today" stats
      if (!db.objectStoreNames.contains('stats')) {
        db.createObjectStore('stats', { keyPath: 'day' })
      }
      // v5: translations already made, so they are instant and work offline
      if (!db.objectStoreNames.contains('translations')) {
        db.createObjectStore('translations', { keyPath: 'id' }).createIndex('bookId', 'bookId')
      }
    }
    req.onsuccess = () => {
      const db = req.result
      // another tab wants to upgrade the schema: release our connection so
      // the upgrade isn't blocked (a blocked upgrade wedges every tab)
      db.onversionchange = () => db.close()
      resolve(db)
    }
    req.onerror = () => reject(req.error)
    req.onblocked = () => console.warn(
      'everyread: database upgrade blocked — close other Everyread tabs, then reload')
  })
  return dbPromise
}

function tx(store, mode, fn) {
  return openDb().then(db => new Promise((resolve, reject) => {
    const t = db.transaction(store, mode)
    const req = fn(t.objectStore(store))
    t.oncomplete = () => resolve(req?.result)
    t.onerror = () => reject(t.error)
    t.onabort = () => reject(t.error)
  }))
}

const uuid = () =>
  (globalThis.crypto?.randomUUID?.() ?? `${Date.now()}-${Math.random().toString(16).slice(2)}`)

/** Register a book file with its metadata. */
export async function addBook(file, meta = {}) {
  const id = uuid()
  const record = {
    id,
    title: meta.title ?? file.name.replace(/\.[^.]+$/, ''),
    author: meta.author ?? '',
    format: meta.format ?? (file.name.split('.').pop() || '').toLowerCase(),
    size: file.size,
    addedAt: Date.now(),
    cover: meta.cover ?? null, // Blob | null
    sha256: meta.sha256 ?? null, // content hash — duplicate detection
  }
  // file first, then both rows in one transaction: a failed import can't
  // leave a card in the library without its book
  const row = await storeFile(id, file, record)
  const db = await openDb()
  try {
    await new Promise((resolve, reject) => {
      const t = db.transaction(['books', 'files'], 'readwrite')
      t.objectStore('books').put(record)
      t.objectStore('files').put(row)
      t.oncomplete = () => resolve()
      t.onerror = t.onabort = () => reject(t.error)
    })
  } catch (e) {
    if (row.opfs) await filestore.removeFile(id)
    throw e
  }
  return record
}

// the engines detect CBZ/FB2 by file name and type, and OPFS keeps neither
const pointerRow = (id, file, book) => ({
  id, opfs: true, size: file.size, type: file.type,
  name: file.name ?? `${book?.title ?? 'book'}.${book?.format ?? ''}`,
})

/** Store a book file; returns its `files` row (falls back to a blob row). */
async function storeFile(id, file, book) {
  if (filestore.supported()) {
    try {
      await filestore.putFile(id, file)
      return pointerRow(id, file, book)
    } catch (e) {
      console.warn('everyread: OPFS write failed, using IndexedDB', e)
    }
  }
  return { id, blob: file }
}

/** Move book files stored as IndexedDB blobs into OPFS, one at a time. The
 *  blob is replaced only after its copy is verified; on failure it stays and
 *  the next launch tries again. */
export async function migrateFilesToOpfs() {
  if (!filestore.supported()) return
  const run = async () => {
    for (const id of await tx('files', 'readonly', s => s.getAllKeys())) {
      const row = await tx('files', 'readonly', s => s.get(id))
      if (!row?.blob) continue
      try {
        await filestore.putFile(id, row.blob)
        const next = pointerRow(id, row.blob, await getBook(id))
        // the book may have been deleted while its file was being copied
        let swapped = false
        await tx('files', 'readwrite', s => {
          const req = s.get(id)
          req.onsuccess = () => {
            if (req.result?.blob) { s.put(next); swapped = true }
          }
        })
        if (!swapped) await filestore.removeFile(id)
      } catch (e) {
        console.warn('everyread: could not move a book to OPFS, will retry', e)
      }
    }
  }
  // one tab at a time; a second tab simply skips
  if (!navigator.locks) return run()
  return navigator.locks.request('everyread-opfs-migration', { ifAvailable: true },
    lock => lock && run())
}

/** Find an existing book with identical content (by SHA-256), if any. */
export async function findBookByHash(sha256Hex) {
  if (!sha256Hex) return null
  const db = await openDb()
  return new Promise((resolve, reject) => {
    const t = db.transaction('books', 'readonly')
    const req = t.objectStore('books').index('sha256').get(sha256Hex)
    t.oncomplete = () => resolve(req.result ?? null)
    t.onerror = () => reject(t.error)
  })
}

/** One-time: hash stored files for records created before sha256 existed,
 *  so duplicate detection covers the whole legacy library. */
export async function backfillHashes() {
  const books = (await tx('books', 'readonly', s => s.getAll())) || []
  for (const b of books) {
    if (b.sha256) continue
    const file = await getFile(b.id)
    if (!file) continue
    try {
      const sha = await sha256(await file.arrayBuffer())
      await tx('books', 'readwrite', s => {
        const req = s.get(b.id)
        // it may have been deleted meanwhile: don't bring it back
        req.onsuccess = () => { if (req.result) s.put({ ...req.result, sha256: sha }) }
      })
    } catch { /* unreadable blob — leave unhashed */ }
  }
}

/** Earlier versions stored some titles and authors as foliate-js objects, which
 *  showed as "[object Object]": make them text. */
export async function repairNames() {
  await tx('books', 'readwrite', s => {
    const req = s.getAll()
    req.onsuccess = () => {
      for (const b of req.result) {
        if (typeof b.title === 'string' && typeof b.author === 'string') continue
        s.put({ ...b, title: textOf(b.title) || 'book', author: authorText(b.author) })
      }
    }
  })
}

export async function listBooks() {
  const books = (await tx('books', 'readonly', s => s.getAll())) || []
  return books.sort((a, b) => b.addedAt - a.addedAt)
}

export async function getBook(id) {
  return tx('books', 'readonly', s => s.get(id))
}

/** Change part of a book's record. A book deleted meanwhile stays deleted;
 *  returns whether it was still there. */
export async function updateBook(id, patch) {
  const before = await tx('books', 'readwrite', s => {
    const req = s.get(id)
    req.onsuccess = () => { if (req.result) s.put({ ...req.result, ...patch }) }
    return req
  })
  return !!before
}

export async function getFile(id) {
  const row = await tx('files', 'readonly', s => s.get(id))
  if (!row?.opfs) return row?.blob ?? null
  const stored = await filestore.readFile(id)
  return stored && new File([stored], row.name, { type: row.type })
}

/** Delete a book and all we keep about it, in one transaction: if that fails,
 *  the book stays whole. */
export async function deleteBook(id) {
  const db = await openDb()
  await new Promise((resolve, reject) => {
    const byId = ['books', 'files', 'state']
    const byBook = ['annotations', 'bookmarks', 'translations']
    const t = db.transaction([...byId, ...byBook], 'readwrite')
    t.oncomplete = () => resolve()
    t.onerror = t.onabort = () => reject(t.error)
    for (const name of byId) t.objectStore(name).delete(id)
    for (const name of byBook) {
      t.objectStore(name).index('bookId').openCursor(id).onsuccess = e => {
        const cursor = e.target.result
        if (cursor) { cursor.delete(); cursor.continue() }
      }
    }
  })
  // OPFS can't join the transaction; removeOrphanFiles() catches a crash here
  await filestore.removeFile(id)
}

/** Remove book files that a crash left without a `files` row. A new file has no
 *  row yet while another tab is importing it, so only those over a day old. */
export async function removeOrphanFiles() {
  if (!filestore.supported()) return
  const files = await filestore.listFiles()
  const known = new Set(await tx('files', 'readonly', s => s.getAllKeys()))
  for (const { id, lastModified } of files) {
    if (!known.has(id) && Date.now() - lastModified > 864e5) await filestore.removeFile(id)
  }
}

/** Reading state per book: { bookId, fraction, locator, updatedAt, movedAt,
 *  syncedMarks, seenAt, finished, finishedAt }. `updatedAt`: last opened; `movedAt`: when
 *  the position last changed, which is what sync compares; `syncedMarks`,
 *  `seenAt`: see sync.js; `finished`: true, false (unmarked while at the end) or null (follow
 *  the position); `finishedAt`: when that changed. */
export async function getState(id) {
  return (await tx('state', 'readonly', s => s.get(id))) ?? null
}

/** Change part of a book's state, in one transaction: sync and the reader may
 *  write at the same time. `patch` may be a function of the current state. */
export async function saveState(bookId, patch) {
  return tx('state', 'readwrite', s => {
    const req = s.get(bookId)
    req.onsuccess = () => {
      const prev = req.result ?? {}
      const next = typeof patch === 'function' ? patch(prev) : patch
      s.put({ ...prev, ...next, bookId, updatedAt: next.updatedAt ?? Date.now() })
    }
  })
}

const atEnd = state => (state?.fraction ?? 0) >= 0.98

/** Has the book been read? As marked by hand, else by the position. */
export const isFinished = state => state?.finished ?? atEnd(state)

/** Mark a book finished or not. This isn't reading: `updatedAt` stays. */
export const setFinished = (bookId, on) => saveState(bookId, prev => ({
  finished: on || (atEnd(prev) ? false : null),
  finishedAt: Date.now(), updatedAt: prev.updatedAt ?? 0,
}))

/** Correct how read aloud says a word; null takes the correction out. This isn't
 *  reading either. Returns all of the book's corrections. */
export async function setSayAs(bookId, word, spoken) {
  await saveState(bookId, prev => {
    const { [word]: _, ...rest } = prev.sayAs ?? {}
    return { sayAs: spoken ? { ...rest, [word]: spoken } : rest, updatedAt: prev.updatedAt ?? 0 }
  })
  return (await getState(bookId))?.sayAs ?? {}
}

/** Save where the reader is. Leaving the end of a book that was unmarked there
 *  lets the position decide again, so reading to the end counts anew. */
export const savePosition = (bookId, patch) => saveState(bookId, prev =>
  prev.finished === false && !atEnd({ ...prev, ...patch })
    ? { ...patch, finished: null, finishedAt: Date.now() } : patch)

/** Ask the browser to keep our data (prevents storage eviction, esp. iOS). */
export async function requestPersistence() {
  try { if (navigator.storage?.persist) await navigator.storage.persist() } catch { /* noop */ }
}

// ---------- annotations (highlights & quotes) ----------

/** Add a highlight/quote. Returns the stored record (with its id). */
export async function addAnnotation(rec) {
  const record = { id: uuid(), createdAt: Date.now(), ...rec }
  await tx('annotations', 'readwrite', s => s.put(record))
  return record
}

/** All annotations for a book, oldest first. */
export async function listAnnotations(bookId) {
  const db = await openDb()
  return new Promise((resolve, reject) => {
    const t = db.transaction('annotations', 'readonly')
    const req = t.objectStore('annotations').index('bookId').getAll(bookId)
    t.oncomplete = () => resolve((req.result || []).sort((a, b) => a.createdAt - b.createdAt))
    t.onerror = () => reject(t.error)
  })
}

export async function getAnnotation(id) {
  return tx('annotations', 'readonly', s => s.get(id))
}

export async function deleteAnnotation(id) {
  await tx('annotations', 'readwrite', s => s.delete(id))
}

// ---------- reading stats (daily buckets) ----------

/** The reader's own calendar day (not the UTC one), as YYYY-MM-DD. */
export const dayKey = (d = new Date()) => [d.getFullYear(), d.getMonth() + 1, d.getDate()]
  .map(n => String(n).padStart(2, '0')).join('-')

/** Add reading seconds to today's bucket. */
export async function addReadingSeconds(seconds) {
  if (!(seconds > 0)) return
  const db = await openDb()
  const day = dayKey()
  return new Promise((resolve, reject) => {
    const t = db.transaction('stats', 'readwrite')
    const store = t.objectStore('stats')
    const req = store.get(day)
    req.onsuccess = () => {
      const rec = req.result ?? { day, seconds: 0 }
      rec.seconds += seconds
      store.put(rec)
    }
    t.oncomplete = () => resolve()
    t.onerror = () => reject(t.error)
  })
}

/** All daily buckets, oldest first: [{day, seconds}] */
export async function listStatsDays() {
  const days = (await tx('stats', 'readonly', s => s.getAll())) || []
  return days.sort((a, b) => a.day < b.day ? -1 : 1)
}

/** Reading streak: consecutive days (ending today or yesterday) with reading. */
export function computeStreak(days) {
  const read = new Set(days.filter(d => (d.seconds ?? 0) > 0).map(d => d.day))
  const cur = new Date()
  cur.setHours(12, 0, 0, 0) // noon exists on every day, also when the clocks change
  if (!read.has(dayKey(cur))) cur.setDate(cur.getDate() - 1) // today not read yet
  let streak = 0
  while (read.has(dayKey(cur))) { streak++; cur.setDate(cur.getDate() - 1) }
  return streak
}

// ---------- bookmarks ----------

/** Add a bookmark. Returns the stored record. */
export async function addBookmark(rec) {
  const record = { id: uuid(), createdAt: Date.now(), ...rec }
  await tx('bookmarks', 'readwrite', s => s.put(record))
  return record
}

/** All bookmarks for a book, oldest first. */
export async function listBookmarks(bookId) {
  const db = await openDb()
  return new Promise((resolve, reject) => {
    const t = db.transaction('bookmarks', 'readonly')
    const req = t.objectStore('bookmarks').index('bookId').getAll(bookId)
    t.oncomplete = () => resolve((req.result || []).sort((a, b) => a.createdAt - b.createdAt))
    t.onerror = () => reject(t.error)
  })
}

export async function deleteBookmark(id) {
  await tx('bookmarks', 'readwrite', s => s.delete(id))
}

// ---------- translations (device-only: never part of a Drive backup) ----------

const translationId = ({ bookId, src, tgt, text }) =>
  sha256(new TextEncoder().encode([bookId, src, tgt, text].join('\n')))

export async function getTranslation(what) {
  const id = await translationId(what)
  return (await tx('translations', 'readonly', s => s.get(id)))?.out ?? null
}

export async function saveTranslation({ out, ...what }) {
  const id = await translationId(what)
  await tx('translations', 'readwrite', s => s.put({ id, bookId: what.bookId, out }))
}
