// Getting a file out of the app: a book to share or download, or an export.

import * as db from './db.js'

// stored files often come without a type, and the share sheet needs one
const TYPES = {
  epub: 'application/epub+zip', pdf: 'application/pdf', txt: 'text/plain', md: 'text/markdown',
  mobi: 'application/x-mobipocket-ebook', azw3: 'application/vnd.amazon.ebook',
  fb2: 'application/x-fictionbook+xml', cbz: 'application/vnd.comicbook+zip',
}

/** "Title - Author.ext", without what file systems don't allow. */
export function fileName({ title, author, format }) {
  const clean = s => (s ?? '').replace(/[\\/:*?"<>|\p{Cc}]+/gu, ' ').replace(/\s+/g, ' ').trim()
  const base = [clean(title), clean(author)].filter(Boolean).join(' - ')
  // file systems count bytes (255): 80 characters fit in any script
  const short = [...base].slice(0, 80).join('').replace(/^\.+|[. ]+$/g, '')
  return `${short || 'book'}.${format}`
}

/** The book's original file under a readable name; null if it is gone. */
export async function bookFile(book) {
  const file = await db.getFile(book.id)
  return file && new File([file], fileName(book),
    { type: TYPES[book.format] ?? file.type })
}

/** Can this browser share files like this one? It may still refuse later. */
export const canShare = file => {
  try { return !!navigator.share && !!navigator.canShare?.({ files: [file] }) } catch { return false }
}

export function saveFile(blob, name) {
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url
  a.download = name
  a.click()
  setTimeout(() => URL.revokeObjectURL(url), 60000) // a big book takes a while
}
