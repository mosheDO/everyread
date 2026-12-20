// Engine for reflowable formats: EPUB 2/3, MOBI, AZW3/KF8, FB2, CBZ.
// Powered by foliate-js (MIT) — <foliate-view> custom element.

import { makeBook } from 'foliate-js/view.js'
import 'foliate-js/view.js' // registers <foliate-view>

/**
 * Open a book file in a container.
 * Returns an engine handle: { metadata, prev, next, goTo, goToFraction,
 *                             setTheme, destroy }.
 */
export async function createFoliateReader({ container, file, locator, theme, onRelocate }) {
  const book = await makeBook(file)
  const view = document.createElement('foliate-view')
  container.append(view)

  await view.open(book)
  if (locator) {
    try { await view.init({ lastLocation: locator }) }
    catch { await view.goToFraction(0) }
  }

  view.addEventListener('relocate', e => {
    const d = e.detail
    onRelocate?.({
      fraction: d.fraction ?? 0,
      locator: view.lastLocation,
      // human label, e.g. "12 / 340" when the book has page metadata
      label: d.pageItem
        ? `${d.pageItem.current} / ${d.pageItem.total}`
        : d.section != null && d.sectionTotal != null
          ? `${d.section + 1} / ${d.sectionTotal}`
          : null,
    })
  })

  const applyTheme = t => {
    const css = `:root { background: ${t.bg}; color: ${t.fg} }
      html, body { background: ${t.bg} }
      body { line-height: 1.65; font-kerning: normal; hanging-punctuation: allow-end }
      p { text-align: justify; text-wrap: pretty; hyphens: auto }`
    try { view.renderer.setStyles?.(css) } catch { /* older API */ }
  }
  applyTheme(theme)

  return {
    metadata: {
      title: book?.metadata?.title,
      author: Array.isArray(book?.metadata?.author)
        ? book.metadata.author.map(a => a?.name ?? a).join(', ')
        : book?.metadata?.author,
    },
    async getCover() { return book?.getCover?.() ?? null },
    prev: () => view.prev(),
    next: () => view.next(),
    goTo: target => view.goTo(target),
    goToFraction: frac => view.goToFraction(frac),
    setTheme: applyTheme,
    destroy: () => { try { view.destroy?.() } catch {} view.remove() },
  }
}
