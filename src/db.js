// Everyread — local database (IndexedDB), zero dependencies.
// Books live on-device. Nothing ever leaves it (until optional sync is added).

const DB_NAME = 'everyread'
const VERSION = 1

let dbPromise = null

function openDb() {
  if (dbPromise) return dbPromise
  dbPromise = new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, VERSION)
    req.onupgradeneeded = () => {
      const db = req.result
      if (!db.objectStoreNames.contains('books')) db.createObjectStore('books', { keyPath: 'id' })
      if (!db.objectStoreNames.contains('files')) db.createObjectStore('files', { keyPath: 'id' })
      if (!db.objectStoreNames.contains('state')) db.createObjectStore('state', { keyPath: 'bookId' })
    }
    req.onsuccess = () => resolve(req.result)
    req.onerror = () => reject(req.error)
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
  }
  await tx('books', 'readwrite', s => s.put(record))
  await tx('files', 'readwrite', s => s.put({ id, blob: file }))
  return record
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
