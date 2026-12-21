// Everyread — local database (IndexedDB), zero dependencies.
// Books live on-device. Nothing ever leaves it (until optional sync is added).

const DB_NAME = 'everyread'
const VERSION = 3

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
  await tx('books', 'readwrite', s => s.put(record))
  await tx('files', 'readwrite', s => s.put({ id, blob: file }))
  return record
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
      await tx('books', 'readwrite', s => s.put({ ...b, sha256: sha }))
    } catch { /* unreadable blob — leave unhashed */ }
  }
}

export async function listBooks() {
  const books = (await tx('books', 'readonly', s => s.getAll())) || []
  return books.sort((a, b) => b.addedAt - a.addedAt)
}

export async function getBook(id) {
  return tx('books', 'readonly', s => s.get(id))
}

export async function getFile(id) {
  const row = await tx('files', 'readonly', s => s.get(id))
  return row?.blob ?? null
}

export async function deleteBook(id) {
  await tx('books', 'readwrite', s => s.delete(id))
  await tx('files', 'readwrite', s => s.delete(id))
  await tx('state', 'readwrite', s => s.delete(id))
  await clearAnnotations(id).catch(() => {})
  await clearBookmarks(id).catch(() => {})
}

/** Reading state per book: { bookId, fraction, locator, updatedAt } */
export async function getState(id) {
  return (await tx('state', 'readonly', s => s.get(id))) ?? null
}

export async function saveState(bookId, patch) {
  const prev = (await getState(bookId)) || { bookId }
  return tx('state', 'readwrite', s =>
    s.put({ ...prev, ...patch, bookId, updatedAt: Date.now() }))
}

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

export async function clearAnnotations(bookId) {
  const db = await openDb()
  return new Promise((resolve, reject) => {
    const t = db.transaction('annotations', 'readwrite')
    const idx = t.objectStore('annotations').index('bookId')
    const req = idx.openCursor(bookId)
    req.onsuccess = () => {
      const cursor = req.result
      if (cursor) { cursor.delete(); cursor.continue() }
    }
    t.oncomplete = () => resolve()
    t.onerror = () => reject(t.error)
  })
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

export async function clearBookmarks(bookId) {
  const db = await openDb()
  return new Promise((resolve, reject) => {
    const t = db.transaction('bookmarks', 'readwrite')
    const idx = t.objectStore('bookmarks').index('bookId')
    const req = idx.openCursor(bookId)
    req.onsuccess = () => {
      const cursor = req.result
      if (cursor) { cursor.delete(); cursor.continue() }
    }
    t.oncomplete = () => resolve()
    t.onerror = () => reject(t.error)
  })
}
