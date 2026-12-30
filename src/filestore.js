// Book files in the Origin Private File System (OPFS): real files, private to
// this origin, faster and sturdier than IndexedDB blobs for large libraries.
// Only bytes live here — db.js keeps each file's name and type.

const DIR = 'books'

const booksDir = async () =>
  (await navigator.storage.getDirectory()).getDirectoryHandle(DIR, { create: true })

/** Some browsers have OPFS but cannot write it from a page (older Safari). */
export const supported = () =>
  typeof navigator.storage?.getDirectory === 'function'
  && 'createWritable' in (globalThis.FileSystemFileHandle?.prototype ?? {})

/** Write a file and verify its size. Throws — leaving nothing behind — on failure. */
export async function putFile(id, blob) {
  const dir = await booksDir()
  try {
    const handle = await dir.getFileHandle(id, { create: true })
    const out = await handle.createWritable()
    try {
      await out.write(blob)
      await out.close() // contents appear atomically here
    } catch (e) {
      await out.abort().catch(() => {})
      throw e
    }
    const { size } = await handle.getFile()
    if (size !== blob.size) throw new Error(`stored ${size} of ${blob.size} bytes`)
  } catch (e) {
    await dir.removeEntry(id).catch(() => {})
    throw e
  }
}

/** The stored file, or null when it doesn't exist. */
export async function readFile(id) {
  try {
    return await (await (await booksDir()).getFileHandle(id)).getFile()
  } catch (e) {
    if (e?.name === 'NotFoundError') return null
    throw e
  }
}

/** Every stored file: [{ id, lastModified }] */
export async function listFiles() {
  const files = []
  for await (const [id, handle] of (await booksDir()).entries()) {
    files.push({ id, lastModified: (await handle.getFile()).lastModified })
  }
  return files
}

export async function removeFile(id) {
  try { await (await booksDir()).removeEntry(id) } catch { /* not there */ }
}
