// Engine for plain text / markdown files. Simple, honest reflowable scroll.

export async function createTextReader({ container, file, fraction = 0, theme, onProgress, onCenterTap }) {
  const text = await file.text()

  const scroll = document.createElement('div')
  scroll.className = 'text-scroll'
  scroll.dir = 'auto' // Hebrew/Arabic files read right to left
  scroll.textContent = text
  container.append(scroll)
  scroll.style.background = theme.bg
  scroll.style.color = theme.fg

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
    if (x < r.width * 0.25) scroll.scrollBy({ top: -scroll.clientHeight * 0.9, behavior: 'smooth' })
    else if (x > r.width * 0.75) scroll.scrollBy({ top: scroll.clientHeight * 0.9, behavior: 'smooth' })
    else onCenterTap?.()
  })

  // restore position
  requestAnimationFrame(() => {
    const max = scroll.scrollHeight - scroll.clientHeight
    scroll.scrollTop = (max > 0 ? fraction : 1) * max
    report()
  })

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
      const px = Math.min(28, Math.max(12, parseFloat(getComputedStyle(scroll).fontSize) + delta * 8))
      scroll.style.fontSize = `${px}px`
    },
    fontScale: () => parseFloat(getComputedStyle(scroll).fontSize) / 17,
    destroy: () => scroll.remove(),
  }
}
