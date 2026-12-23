// Drive sync engine. Everything is keyed by the book's SHA-256 — local ids
// are per-device UUIDs, but content hashes are stable across devices, which
// makes backup/restore dedupe-safe on both sides (local AND Drive).
//
// Backup layout in the user's Drive (visible to them):
//   Everyread/
//     library.json     — books + positions + highlights + bookmarks, by sha
//     books/{sha}.{format} — the book files themselves

import * as db from './db.js'
import { ensureFolder, findFile, listChildren, uploadFile, downloadFile, trashFile } from './drive.js'
import { importFiles } from './library.js'
import { t } from './i18n.js'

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

/** The backup as it is in Drive: folder ids, book files and snapshot (null
 *  when there is none). Null without an Everyread folder. Throws on a snapshot
 *  this version can't read, so that nobody overwrites it. */
async function readRemote(token) {
  const root = await findFile(token, FOLDER)
  if (!root) return null
  const rootFiles = await listChildren(token, root.id)
  const libId = rootFiles.find(f => f.name === LIBRARY_FILE)?.id
  const booksDir = rootFiles.find(f => f.name === BOOKS_DIR)?.id
  let snap = null
  if (libId) {
    snap = JSON.parse(await (await downloadFile(token, libId)).text())
    if (snap?.version !== 1) throw new Error(t('err_backup_format'))
  }
  return { rootId: root.id, libId, snap,
    bookFiles: booksDir ? await listChildren(token, booksDir) : [] }
}

const writeSnapshot = (token, snap, { rootId, libId }) =>
  uploadFile(token, LIBRARY_FILE, 'application/json',
    new Blob([JSON.stringify(snap)], { type: 'application/json' }),
    { parentId: rootId, existingId: libId })

/** The part of a snapshot about the books whose hash passes `keep`. */
const filterSnapshot = (snap, keep) => ({
  ...snap,
  books: (snap.books ?? []).filter(b => keep(b.sha256)),
  states: Object.fromEntries(Object.entries(snap.states ?? {}).filter(([sha]) => keep(sha))),
  annotations: (snap.annotations ?? []).filter(a => keep(a.sha)),
  bookmarks: (snap.bookmarks ?? []).filter(b => keep(b.sha)),
})

/** Back the library up to Drive. Books that are only in the backup (removed
 *  from this device, or added on another one) stay in it. Returns the number
 *  of this device's books included. */
export async function backupToDrive(token, { onProgress } = {}) {
  const snap = await snapshotLocal()
  if (!snap.books.length) throw new Error(t('err_nothing_to_back_up'))
  const remote = await readRemote(token)
  const rootId = remote?.rootId ?? await ensureFolder(token, FOLDER)
  const booksDir = await ensureFolder(token, BOOKS_DIR, rootId)
  const remoteBooks = new Set((remote?.bookFiles ?? []).map(f => f.name))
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
  const here = new Set(snap.books.map(b => b.sha256))
  const others = filterSnapshot(remote?.snap ?? {}, sha => !here.has(sha))
  await writeSnapshot(token, {
    ...snap,
    books: [...snap.books, ...others.books],
    states: { ...others.states, ...snap.states },
    annotations: [...snap.annotations, ...others.annotations],
    bookmarks: [...snap.bookmarks, ...others.bookmarks],
  }, { rootId, libId: remote?.libId })
  localStorage.setItem('everyread-last-sync', String(Date.now()))
  return snap.books.length
}

/** Remove one book from the backup: its file goes to Drive's trash, its entries
 *  leave the snapshot. Does nothing when the book isn't backed up. */
export async function deleteFromDrive(token, sha256) {
  const remote = sha256 && await readRemote(token)
  if (!remote) return
  for (const f of remote.bookFiles)
    if (f.name.startsWith(`${sha256}.`)) await trashFile(token, f.id)
  if (remote.snap?.books?.some(b => b.sha256 === sha256))
    await writeSnapshot(token, filterSnapshot(remote.snap, sha => sha !== sha256), remote)
}

/** Restore from Drive into the local library (books + positions +
 *  highlights + bookmarks). Returns the number of books imported. */
export async function restoreFromDrive(token, { onProgress } = {}) {
  const { snap, bookFiles } = await readRemote(token) ?? {}
  if (!snap) throw new Error(t('err_no_backup'))
  const remoteBooks = new Map(bookFiles.map(f => [f.name, f]))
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
