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

// A highlight or bookmark that is on one side only is either new there or
// deleted on the other. The book's state row tells which: `syncedMarks` lists
// the ones this device had when it last synced, by content (ids are local).
const annotationKey = a => `a:${a.kind}:${a.cfi}`
const bookmarkKey = b => b.cfi != null ? `b:${b.cfi}`
  : b.page != null ? `b:p${b.page}` : `b:f${b.fraction}`

/** One book's marks from both sides: new ones stay, deleted ones go. */
function mergeMarks(local, remote, base, keyOf) {
  const here = new Set(local.map(keyOf)), there = new Set(remote.map(keyOf))
  return [...local.filter(m => there.has(keyOf(m)) || !base.has(keyOf(m))),
    ...remote.filter(m => !here.has(keyOf(m)) && !base.has(keyOf(m)))]
}

/** Is position `a` further into the book than `b`? With the same time they are
 *  one place, taken over from each other: its fraction depends on the screen. */
export const isFurther = (a, b) => {
  const at = a.updatedAt ?? 0, bt = b.updatedAt ?? 0
  const d = at === bt ? 0 : (a.fraction ?? 0) - (b.fraction ?? 0)
  return d > 0 || (d === 0 && at > bt)
}

/** The further position, and the later finished mark, which may be the other
 *  side's; reading time never goes back. */
const mergeState = (local, remote) => {
  if (!local || !remote) return local ?? remote
  const { finished, finishedAt } = (remote.finishedAt ?? 0) > (local.finishedAt ?? 0) ? remote : local
  return { ...(isFurther(local, remote) ? local : remote),
    finished, finishedAt,
    readSeconds: Math.max(local.readSeconds ?? 0, remote.readSeconds ?? 0) }
}

/** Change what sync remembers about a book; that isn't opening it. */
const saveSyncInfo = (id, info) => db.saveState(id,
  prev => ({ ...info, updatedAt: prev.updatedAt ?? 0 }))

/** Remember which marks are known to both sides. */
const saveSyncedMarks = (id, marks) => saveSyncInfo(id, { syncedMarks: [...marks] })

// The backup keeps the furthest position. `seenAt` in a book's state row is the
// time of the last one this device took over, passed or sent: it isn't moved
// there again, or paging back would be undone by every sync.

/** One sync at a time, in all tabs: each one reads the backup, merges and
 *  writes it back. */
const exclusive = fn => navigator.locks ? navigator.locks.request('everyread-sync', fn) : fn()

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
      updatedAt: st.movedAt ?? st.updatedAt ?? 0, // when the position changed
      finished: st.finished ?? null, finishedAt: st.finishedAt ?? 0,
    }
    for (const a of await db.listAnnotations(b.id)) snap.annotations.push({ sha: b.sha256, ...a })
    for (const bm of await db.listBookmarks(b.id)) snap.bookmarks.push({ sha: b.sha256, ...bm })
  }
  return snap
}

/** The backup as it is in Drive: folder ids, book files and snapshot (null
 *  when there is none). Null without an Everyread folder. Throws on a snapshot
 *  this version can't read, so that nobody overwrites it. */
async function readRemote() {
  const root = await findFile(FOLDER)
  if (!root) return null
  const rootFiles = await listChildren(root.id)
  const libId = rootFiles.find(f => f.name === LIBRARY_FILE)?.id
  const booksDir = rootFiles.find(f => f.name === BOOKS_DIR)?.id
  let snap = null
  if (libId) {
    snap = JSON.parse(await (await downloadFile(libId)).text())
    if (snap?.version !== 1) throw new Error(t('err_backup_format'))
  }
  return { rootId: root.id, libId, snap,
    bookFiles: booksDir ? await listChildren(booksDir) : [] }
}

const writeSnapshot = (snap, { rootId, libId }) =>
  uploadFile(LIBRARY_FILE, 'application/json',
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

/** Back the library up to Drive, merged with what other devices put there.
 *  Books that are only in the backup (removed from this device, or added on
 *  another one) stay in it. Returns the number of this device's books included.
 *  `auto` (nobody asked for it): leaves out books that were removed from Drive
 *  on another device, instead of uploading them again. */
export const backupToDrive = options => exclusive(() => backup(options))

async function backup({ onProgress, auto = false } = {}) {
  let snap = await snapshotLocal()
  let remote = await readRemote()
  if (auto) {
    const wanted = new Set((remote?.snap?.books ?? []).map(b => b.sha256))
    for (const b of snap.books)
      if (!(await db.getState(b.id))?.syncedMarks) wanted.add(b.sha256) // never synced: new
    snap = filterSnapshot(snap, sha => wanted.has(sha))
    if (!snap.books.length) return 0
  }
  if (!snap.books.length) throw new Error(t('err_nothing_to_back_up'))
  const rootId = remote?.rootId ?? await ensureFolder(FOLDER)
  const booksDir = await ensureFolder(BOOKS_DIR, rootId)
  const remoteBooks = new Set((remote?.bookFiles ?? []).map(f => f.name))
  let done = 0, uploaded = false
  for (const b of snap.books) {
    onProgress?.({ done, total: snap.books.length, label: b.title })
    const name = `${b.sha256}.${b.format}`
    if (!remoteBooks.has(name)) {
      const file = await db.getFile(b.id)
      if (file) await uploadFile(name,
        file.type || 'application/octet-stream', file, { parentId: booksDir })
      uploaded = true
    }
    done++
    onProgress?.({ done, total: snap.books.length, label: b.title })
  }
  // uploads take a while: merge with what the backup holds by now
  if (uploaded) remote = await readRemote()
  // the snapshot itself (books are immutable; only state ever changes)
  const here = new Set(snap.books.map(b => b.sha256))
  const others = filterSnapshot(remote?.snap ?? {}, sha => !here.has(sha))
  const merged = { ...snap, books: [...snap.books, ...others.books],
    states: others.states, annotations: others.annotations, bookmarks: others.bookmarks }
  const inBackup = new Set((remote?.snap?.books ?? []).map(b => b.sha256))
  const known = new Map() // local id -> keys of the marks this device has
  const sent = new Map() // local id -> time of its position, if that is the one kept
  for (const { id, sha256: sha } of snap.books) {
    const state = mergeState(snap.states[sha], remote?.snap?.states?.[sha])
    if (state) merged.states[sha] = state
    // another device's position is still to be fetched, so it isn't seen yet
    if (state && state.updatedAt === snap.states[sha]?.updatedAt) sent.set(id, state.updatedAt)
    // a book that isn't in the backup (any more) has nothing deleted from it
    const base = new Set(inBackup.has(sha) ? (await db.getState(id))?.syncedMarks : [])
    const keys = new Set()
    for (const [list, keyOf] of [['annotations', annotationKey], ['bookmarks', bookmarkKey]]) {
      const ofBook = marks => (marks ?? []).filter(m => m.sha === sha)
      const local = ofBook(snap[list])
      merged[list].push(...mergeMarks(local, ofBook(remote?.snap?.[list]), base, keyOf))
      for (const m of local) keys.add(keyOf(m))
    }
    known.set(id, keys)
  }
  await writeSnapshot(merged, { rootId, libId: remote?.libId })
  for (const [id, keys] of known) await saveSyncedMarks(id, keys)
  for (const [id, seenAt] of sent) await saveSyncInfo(id, { seenAt })
  localStorage.setItem('everyread-last-sync', String(Date.now()))
  return snap.books.length
}

/** Remove one book from the backup: its file goes to Drive's trash, its entries
 *  leave the snapshot. Does nothing when the book isn't backed up. */
export const deleteFromDrive = sha256 => exclusive(() => remove(sha256))

async function remove(sha256) {
  const remote = sha256 && await readRemote()
  if (!remote) return
  for (const f of remote.bookFiles)
    if (f.name.startsWith(`${sha256}.`)) await trashFile(f.id)
  if (remote.snap?.books?.some(b => b.sha256 === sha256))
    await writeSnapshot(filterSnapshot(remote.snap, sha => sha !== sha256), remote)
}

/** Restore from Drive into the local library (books + positions +
 *  highlights + bookmarks). Returns the number of books imported. Asked for by
 *  the reader, so it also goes back to a position this device has left. */
export const restoreFromDrive = options => exclusive(async () => {
  const { snap, bookFiles } = await readRemote() ?? {}
  if (!snap) throw new Error(t('err_no_backup'))
  return restore(snap, bookFiles, { ...options, again: true })
})

/** Take over what other devices read and marked, in the books that are on this
 *  device: it never adds books, since one may have been removed here on
 *  purpose. The position of the open book (`isOpen`) belongs to the reader:
 *  `onOpenBook` gets the one in the backup instead, and returns whether it has
 *  dealt with it. */
export const pullFromDrive = ({ isOpen, onOpenBook } = {}) => exclusive(async () => {
  const { snap } = await readRemote() ?? {}
  if (!snap) return
  const here = new Set((await db.listBooks()).map(b => b.sha256))
  await restore(filterSnapshot(snap, sha => here.has(sha)), [], { isOpen, onOpenBook })
})

async function restore(snap, bookFiles, { onProgress, isOpen, onOpenBook, again = false } = {}) {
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
    const blob = await downloadFile(remote.id)
    files.push(new File([blob], `${b.title}.${b.format}`))
  }
  // import through the normal pipeline: metadata + covers extracted,
  // content-hash dedupe prevents duplicates on this device
  const added = files.length ? (await importFiles(files, { silent: true })).added.length : 0

  // map content hashes -> fresh local ids, then apply remote state
  const bySha = new Map(
    (await db.listBooks()).filter(b => b.sha256).map(b => [b.sha256, b.id]))
  for (const [sha, st] of Object.entries(snap.states ?? {})) {
    const id = bySha.get(sha)
    if (!id) continue
    const local = await db.getState(id)
    if ((st.finishedAt ?? 0) > (local?.finishedAt ?? 0))
      await db.saveState(id, prev => ({ finished: st.finished, finishedAt: st.finishedAt,
        updatedAt: prev.updatedAt ?? 0 }))
    const at = st.updatedAt ?? 0
    const seen = !again && at === local?.seenAt
    if (isOpen?.(id)) {
      if (!seen && await onOpenBook(id, st)) await saveSyncInfo(id, { seenAt: at })
      continue
    }
    const readSeconds = Math.max(st.readSeconds ?? 0, local?.readSeconds ?? 0)
    // keep the time it was read at: it is still the same position
    if (!local || (!seen && isFurther(st,
      { fraction: local.fraction, updatedAt: local.movedAt ?? local.updatedAt })))
      await db.saveState(id, { fraction: st.fraction, locator: st.locator, page: st.page,
        readSeconds, seenAt: at, movedAt: at, updatedAt: Math.max(at, local?.updatedAt ?? 0) })
    else if (!seen || readSeconds > (local.readSeconds ?? 0))
      await saveSyncInfo(id, { readSeconds, seenAt: at })
  }
  for (const { sha256: sha } of snap.books ?? []) {
    const id = bySha.get(sha)
    if (!id) continue
    // marks that are only on this device stay out of the list: not synced yet
    const synced = new Set((await db.getState(id))?.syncedMarks)
    const annotations = new Set((await db.listAnnotations(id)).map(annotationKey))
    for (const a of (snap.annotations ?? []).filter(a => a.sha === sha)) {
      synced.add(annotationKey(a))
      if (annotations.has(annotationKey(a))) continue
      await db.addAnnotation({ bookId: id, cfi: a.cfi, kind: a.kind,
        text: a.text, note: a.note, color: a.color, createdAt: a.createdAt })
    }
    const bookmarks = new Set((await db.listBookmarks(id)).map(bookmarkKey))
    for (const bm of (snap.bookmarks ?? []).filter(b => b.sha === sha)) {
      synced.add(bookmarkKey(bm))
      if (bookmarks.has(bookmarkKey(bm))) continue
      await db.addBookmark({ bookId: id, cfi: bm.cfi, page: bm.page,
        fraction: bm.fraction, label: bm.label, createdAt: bm.createdAt })
    }
    await saveSyncedMarks(id, synced)
  }
  localStorage.setItem('everyread-last-sync', String(Date.now()))
  return added
}
