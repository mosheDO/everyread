// Drive sync engine. Everything is keyed by the book's SHA-256 — local ids
// are per-device UUIDs, but content hashes are stable across devices, which
// makes backup/restore dedupe-safe on both sides (local AND Drive).
//
// Backup layout in the user's Drive (visible to them):
//   Everyread/
//     library.json     — books + positions + highlights + bookmarks, by sha
//     books/{sha}.{format} — the book files themselves

import * as db from './db.js'
import { ensureFolder, findFile, listChildren, uploadFile, downloadFile } from './drive.js'
import { importFiles } from './library.js'

const FOLDER = 'Everyread'
const BOOKS_DIR = 'books'
const LIBRARY_FILE = 'library.json'

/** Snapshot v1 (see header). Books carry a local `id` for the upload loop;
 *  it's ignored on restore (ids differ per device). */
async function snapshotLocal() {
  const books = await db.listBooks()
  const snap = { version: 1, exportedAt: Date.now(), books: [], states: {},
    annotations: [], bookmarks: [] }
  for (const b of books) {
    if (!b.sha256) continue // pre-hash records are backfilled at boot
    snap.books.push({ id: b.id, sha256: b.sha256, title: b.title,
      author: b.author, format: b.format, size: b.size })
    const st = await db.getState(b.id)
    if (st) snap.states[b.sha256] = {
      fraction: st.fraction ?? 0, locator: st.locator ?? null,
      page: st.page ?? null, readSeconds: st.readSeconds ?? 0,
      updatedAt: st.updatedAt ?? 0,
    }
    for (const a of await db.listAnnotations(b.id)) snap.annotations.push({ sha: b.sha256, ...a })
    for (const bm of await db.listBookmarks(b.id)) snap.bookmarks.push({ sha: b.sha256, ...bm })
  }
  return snap
}

/** Back the library up to Drive. Returns the number of books included. */
export async function backupToDrive(token, { onProgress } = {}) {
  const snap = await snapshotLocal()
  if (!snap.books.length) throw new Error('Nothing to back up — your library is empty')
  const root = await ensureFolder(token, FOLDER)
  const booksDir = await ensureFolder(token, BOOKS_DIR, root)
  const rootFiles = await listChildren(token, root)
  const booksFiles = await listChildren(token, booksDir)
  const remoteBooks = new Map(booksFiles.map(f => [f.name, f.id]))
  let done = 0
  for (const b of snap.books) {
    onProgress?.({ done, total: snap.books.length, label: b.title })
    const name = `${b.sha256}.${b.format}`
    if (!remoteBooks.has(name)) {
      const file = await db.getFile(b.id)
      if (file) await uploadFile(token, name,
        file.type || 'application/octet-stream', file, { parentId: booksDir })
    }
    done++
    onProgress?.({ done, total: snap.books.length, label: b.title })
  }
  // the snapshot itself (books are immutable; only state ever changes)
  const libJson = new Blob([JSON.stringify(snap)], { type: 'application/json' })
  const existingId = rootFiles.find(f => f.name === LIBRARY_FILE)?.id
  await uploadFile(token, LIBRARY_FILE, 'application/json', libJson,
    { parentId: root, existingId })
  localStorage.setItem('everyread-last-sync', String(Date.now()))
  return snap.books.length
}

/** Restore from Drive into the local library (books + positions +
 *  highlights + bookmarks). Returns the number of books imported. */
export async function restoreFromDrive(token, { onProgress } = {}) {
  const root = await findFile(token, FOLDER)
  if (!root) throw new Error('No Everyread backup found in your Drive')
  const rootFiles = await listChildren(token, root.id)
  const libFile = rootFiles.find(f => f.name === LIBRARY_FILE)
  const booksDir = rootFiles.find(f => f.name === BOOKS_DIR)
  if (!libFile) throw new Error('No Everyread backup found in your Drive')
  const snap = JSON.parse(await (await downloadFile(token, libFile.id)).text())
  if (snap?.version !== 1) throw new Error('Unsupported backup format')

  const remoteBooks = new Map(
    booksDir ? (await listChildren(token, booksDir.id)).map(f => [f.name, f]) : [])
  const localShas = new Set((await db.listBooks()).map(b => b.sha256))
  const files = []
  let done = 0
  for (const b of snap.books ?? []) {
    done++
    onProgress?.({ done, total: (snap.books ?? []).length, label: b.title })
    if (!b.sha256 || localShas.has(b.sha256)) continue
    const remote = remoteBooks.get(`${b.sha256}.${b.format}`)
    if (!remote) continue
    const blob = await downloadFile(token, remote.id)
    files.push(new File([blob], `${b.title}.${b.format}`))
  }
  // import through the normal pipeline: metadata + covers extracted,
  // content-hash dedupe prevents duplicates on this device
  if (files.length) await importFiles(files, { silent: true })

  // map content hashes -> fresh local ids, then apply remote state
  const bySha = new Map(
    (await db.listBooks()).filter(b => b.sha256).map(b => [b.sha256, b.id]))
  for (const [sha, st] of Object.entries(snap.states ?? {})) {
    const id = bySha.get(sha)
    if (!id) continue
    const local = await db.getState(id)
    if (!local || (st.updatedAt ?? 0) > (local.updatedAt ?? 0)) {
      await db.saveState(id, { fraction: st.fraction, locator: st.locator,
        page: st.page, readSeconds: st.readSeconds })
    }
  }
  for (const a of snap.annotations ?? []) {
    const id = bySha.get(a.sha)
    if (!id) continue
    const local = await db.listAnnotations(id)
    if (local.some(x => x.cfi === a.cfi)) continue
    await db.addAnnotation({ bookId: id, cfi: a.cfi, kind: a.kind,
      text: a.text, note: a.note, color: a.color, createdAt: a.createdAt })
  }
  for (const bm of snap.bookmarks ?? []) {
    const id = bySha.get(bm.sha)
    if (!id) continue
    const local = await db.listBookmarks(id)
    if (local.some(x => x.cfi === bm.cfi || (x.page != null && x.page === bm.page))) continue
    await db.addBookmark({ bookId: id, cfi: bm.cfi, page: bm.page,
      fraction: bm.fraction, label: bm.label, createdAt: bm.createdAt })
  }
  localStorage.setItem('everyread-last-sync', String(Date.now()))
  return files.length
}
