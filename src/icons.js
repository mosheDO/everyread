// The app's icons are <symbol>s at the top of index.html, all on one 24×24 grid.

const SVG = 'http://www.w3.org/2000/svg'

/** An <svg> showing the symbol #i-<name>, in the text colour around it. */
export function icon(name) {
  const svg = document.createElementNS(SVG, 'svg')
  svg.setAttribute('class', 'ico')
  svg.setAttribute('aria-hidden', 'true')
  const use = document.createElementNS(SVG, 'use')
  use.setAttribute('href', `#i-${name}`)
  svg.append(use)
  return svg
}
