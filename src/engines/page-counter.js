// Counts the real pages of every chapter by laying the book out, chapter by
// chapter, in an invisible twin of the reading view. Same element, same size,
// same styles — so the counts are exactly the pages the reader will turn.

import { makeBook } from '../vendor/foliate-js/view.js'

const pause = ms => new Promise(r => setTimeout(r, ms))
const idle = () => new Promise(r => globalThis.requestIdleCallback
  ? requestIdleCallback(r, { timeout: 200 }) : setTimeout(r, 16))

/**
 * Resolves to { counts, starts }, or null when aborted.
 *   counts: pages per section (0 = not part of the reading order, or unreadable)
 *   starts: { href: page within its section } for the given hrefs; left out when
 *           that is the section's first page
 *   view:  the reading <foliate-view> (gives the size and place in the page)
 *   setup: applies the reading view's layout attributes and styles
 *   hrefs: places in the book (Contents entries) to find the page of
 *   busy:  true while the reader is turning a page — counting waits
 */
export async function countPages({ file, view, setup, busy, signal, hrefs = [] }) {
  // its own copy of the book: chapters share resources (images, fonts), and
  // releasing them here must not take them away from the page being read
  const book = await makeBook(file)
  if (signal.aborted) return null
  const twin = document.createElement('foliate-view')
  const { width, height } = view.getBoundingClientRect()
  twin.setAttribute('aria-hidden', 'true')
  twin.inert = true
  twin.style.cssText = `position: absolute; left: 0; top: 0; visibility: hidden;
    pointer-events: none; width: ${width}px; height: ${height}px`
  view.after(twin)
  try {
    await twin.open(book)
    setup(twin.renderer)
    const counts = [], starts = {}
    const targets = new Map() // section index -> [{ href, anchor }]
    for (const href of new Set(hrefs)) {
      try {
        const { index, anchor } = await book.resolveHref(href)
        if (!targets.has(index)) targets.set(index, [])
        targets.get(index).push({ href, anchor })
      } catch { /* leads nowhere */ }
    }
    for (const [index, section] of book.sections.entries()) {
      counts[index] = 0
      if (section.linear === 'no') continue
      await idle()
      while (busy() && !signal.aborted) await pause(50)
      if (signal.aborted) return null
      try {
        await twin.renderer.goTo({ index, anchor: 0 })
        const shown = twin.renderer.getContents()[0]
        if (shown?.index !== index) continue // failed to load
        if (shown.doc.fonts.size) {
          void shown.doc.body.offsetHeight // starts loading the fonts it needs
          await shown.doc.fonts.ready
          if (signal.aborted) return null
          twin.renderer.render()
        }
        // the paginator adds a blank page before and after each chapter
        counts[index] = Math.max(0, twin.renderer.pages - 2)
        // go to each entry as a tap on it would, and see which page that is
        for (const { href, anchor } of targets.get(index) ?? []) {
          if (signal.aborted) return null
          try {
            await twin.renderer.goTo({ index, anchor })
            if (twin.renderer.page > 1) starts[href] = twin.renderer.page
          } catch { /* counts as the start of the section */ }
        }
      } catch (e) {
        console.warn(`everyread: could not count the pages of section ${index}`, e)
      }
    }
    return signal.aborted ? null : { counts, starts }
  } finally {
    try { twin.close() } catch { /* never finished opening */ }
    twin.remove()
    book.destroy?.()
  }
}
