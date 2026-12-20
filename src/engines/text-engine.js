// Engine for plain text / markdown files. Simple, honest reflowable scroll.

export async function createTextReader({ container, file, fraction = 0, theme, onProgress }) {
  const text = await file.text()

  const scroll = document.createElement('div')
  scroll.className = 'text-scroll'
  scroll.textContent = text
  container.append(scroll)
  scroll.style.background = theme.bg
  scroll.style.color = theme.fg

  let reporting = false
  const report = () => {
    if (reporting) return
    reporting = true
    requestAnimationFrame(() => {
      reporting = false
      const max = scroll.scrollHeight - scroll.clientHeight
      const frac = max > 0 ? scroll.scrollTop / max : 1
      onProgress?.({ fraction: frac, label: `${Math.round(frac * 100)}%` })
    })
  }
  scroll.addEventListener('scroll', report, { passive: true })

  // restore position
  requestAnimationFrame(() => {
    const max = scroll.scrollHeight - scroll.clientHeight
    scroll.scrollTop = (max > 0 ? fraction : 1) * max
    report()
  })

  return {
    metadata: { title: null, author: null },
    async getCover() { return null },
    prev: () => { scroll.scrollBy({ top: -scroll.clientHeight * 0.9, behavior: 'smooth' }) },
    next: () => { scroll.scrollBy({ top: scroll.clientHeight * 0.9, behavior: 'smooth' }) },
    goTo: () => {},
    goToFraction: f => {
      const max = scroll.scrollHeight - scroll.clientHeight
      scroll.scrollTop = f * max
    },
    setTheme: t => { scroll.style.background = t.bg; scroll.style.color = t.fg },
    zoomIn: () => { scroll.style.fontSize = `${Math.min(28, parseFloat(getComputedStyle(scroll).fontSize) + 1)}px` },
    zoomOut: () => { scroll.style.fontSize = `${Math.max(12, parseFloat(getComputedStyle(scroll).fontSize) - 1)}px` },
    destroy: () => { scroll.remove() },
  }
}
