// Engine for plain text / markdown files. Simple, honest reflowable scroll.

const BASE_PX = 17             // keep in sync with .text-scroll in styles.css
const DEFAULT_LINE_HEIGHT = 1.75

export async function createTextReader({
  container, file, fraction = 0, theme, fontScale = 1, font = null, lineHeight = null,
  onProgress, onCenterTap, onTurn,
}) {
  const text = await file.text()

  const scroll = document.createElement('div')
  scroll.className = 'text-scroll'
  scroll.dir = 'auto' // Hebrew/Arabic files read right to left
  scroll.textContent = text
  container.append(scroll)
  scroll.style.background = theme.bg
  scroll.style.color = theme.fg

  const fontFaces = document.createElement('style')
  container.append(fontFaces)
  let currentScale = fontScale
  const applyTypography = () => {
    fontFaces.textContent = font?.css ?? ''
    scroll.style.fontFamily = font?.stack ?? ''
    scroll.style.lineHeight = lineHeight ?? ''
    scroll.style.fontSize = `${BASE_PX * currentScale}px`
  }
  applyTypography()
  // the text reflowed: return to the same relative place in it
  const reflow = async change => {
    const place = scroll.scrollTop / scroll.scrollHeight
    const restore = () => {
      textHeight = scroll.scrollHeight
      scroll.scrollTop = place * textHeight
    }
    change()
    restore() // measuring also starts loading the fonts this text needs
    await document.fonts.ready
    restore()
    report()
  }

  let reporting = false
  let currentFraction = fraction
  const report = () => {
    if (reporting) return
    reporting = true
    requestAnimationFrame(() => {
      reporting = false
      const max = scroll.scrollHeight - scroll.clientHeight
      const frac = max > 0 ? scroll.scrollTop / max : 1
      currentFraction = frac
      onProgress?.({ fraction: frac, label: `${Math.round(frac * 100)}%` })
    })
  }
  scroll.addEventListener('scroll', report, { passive: true })
  for (const type of ['wheel', 'touchmove'])
    scroll.addEventListener(type, () => onTurn?.(), { passive: true })

  // taps: edges scroll a page, center toggles immersive mode
  let sx = 0, sy = 0, st = 0, id = -1
  scroll.addEventListener('pointerdown', e => {
    sx = e.clientX; sy = e.clientY; st = Date.now(); id = e.pointerId
  })
  scroll.addEventListener('pointerup', e => {
    if (e.pointerId !== id) return
    id = -1
    if (Date.now() - st > 300) return
    if (Math.hypot(e.clientX - sx, e.clientY - sy) > 12) return
    const r = scroll.getBoundingClientRect()
    const x = e.clientX - r.left
    if (x < r.width * 0.25 || x > r.width * 0.75) onTurn?.()
    if (x < r.width * 0.25) scroll.scrollBy({ top: -scroll.clientHeight * 0.9, behavior: 'smooth' })
    else if (x > r.width * 0.75) scroll.scrollBy({ top: scroll.clientHeight * 0.9, behavior: 'smooth' })
    else onCenterTap?.()
  })

  // restore position (measured with the final font)
  void scroll.offsetHeight
  await document.fonts.ready
  let width = scroll.clientWidth, textHeight = 0
  requestAnimationFrame(() => {
    const max = scroll.scrollHeight - scroll.clientHeight
    scroll.scrollTop = (max > 0 ? fraction : 1) * max
    textHeight = scroll.scrollHeight
    report()
  })

  // a height change leaves the top line where it is;
  // a new width rewraps the text, so find the place again
  const ro = new ResizeObserver(() => {
    if (scroll.clientWidth !== width && textHeight)
      scroll.scrollTop *= scroll.scrollHeight / textHeight
    width = scroll.clientWidth
    textHeight = scroll.scrollHeight
    report()
  })
  ro.observe(scroll)

  return {
    engineKind: 'text',
    metadata: { title: null, author: null },
    async getCover() { return null },
    getTOC() { return null },
    getLocation: () => ({ fraction: currentFraction }),
    prev: () => scroll.scrollBy({ top: -scroll.clientHeight * 0.9, behavior: 'smooth' }),
    next: () => scroll.scrollBy({ top: scroll.clientHeight * 0.9, behavior: 'smooth' }),
    goTo: () => {},
    goToFraction: f => {
      const max = scroll.scrollHeight - scroll.clientHeight
      scroll.scrollTop = f * max
    },
    setTheme: t => { scroll.style.background = t.bg; scroll.style.color = t.fg },
    adjustFont: delta => {
      currentScale = Math.min(2.5, Math.max(0.6, currentScale + delta))
      reflow(applyTypography)
      return currentScale
    },
    fontScale: () => currentScale,
    canSetTypography: true,
    defaultLineHeight: DEFAULT_LINE_HEIGHT,
    setTypography: next => reflow(() => {
      ({ font, lineHeight } = next)
      applyTypography()
    }),
    destroy: () => { ro.disconnect(); fontFaces.remove(); scroll.remove() },
  }
}
