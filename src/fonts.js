// Reading fonts shipped with the app (all SIL OFL 1.1 — public/licenses/fonts.txt).
// The files are precached with the build, so every font works offline.

const files = import.meta.glob(
  '/node_modules/@fontsource/{frank-ruhl-libre,david-libre,heebo,literata,atkinson-hyperlegible,opendyslexic}/files/*-{hebrew,latin,latin-ext}-{400-normal,700-normal,400-italic}.woff2',
  { eager: true, query: '?url', import: 'default' })

// `hebrew`: the font that supplies Hebrew letters where this one has none
export const FONTS = [
  { id: 'frank-ruhl-libre', name: 'Frank Ruhl Libre', generic: 'serif' },
  { id: 'david-libre', name: 'David Libre', generic: 'serif' },
  { id: 'heebo', name: 'Heebo', generic: 'sans-serif' },
  { id: 'literata', name: 'Literata', generic: 'serif', hebrew: 'frank-ruhl-libre' },
  { id: 'atkinson-hyperlegible', name: 'Atkinson Hyperlegible', generic: 'sans-serif', hebrew: 'heebo' },
  { id: 'opendyslexic', name: 'OpenDyslexic', generic: 'sans-serif', hebrew: 'heebo' },
]

// the subsets' ranges, as published by Fontsource / Google Fonts
const RANGES = {
  hebrew: 'U+0307-0308,U+0590-05FF,U+200C-2010,U+20AA,U+25CC,U+FB1D-FB4F',
  'latin-ext': 'U+0100-02BA,U+02BD-02C5,U+02C7-02CC,U+02CE-02D7,U+02DD-02FF,U+0304,U+0308,U+0329,U+1D00-1DBF,U+1E00-1E9F,U+1EF2-1EFF,U+2020,U+20A0-20AB,U+20AD-20C0,U+2113,U+2C60-2C7F,U+A720-A7FF',
  latin: 'U+0000-00FF,U+0131,U+0152-0153,U+02BB-02BC,U+02C6,U+02DA,U+02DC,U+0304,U+0308,U+0329,U+2000-206F,U+20AC,U+2122,U+2191,U+2193,U+2212,U+2215,U+FEFF,U+FFFD',
}

// prefixed, so a font embedded in a book under the same name can't clash
const family = id => `Everyread ${id}`

// Blob URLs: book pages live in blob: iframes, whose requests don't reliably
// go through the service worker — the app fetches the files on their behalf.
const faceCSS = async (id, only = null) => {
  const faces = Object.entries(files).flatMap(([path, url]) => {
    const m = path.match(/\/([\w-]+)\/files\/.+?-(hebrew|latin-ext|latin)-(400|700)-(normal|italic)\.woff2$/)
    return m?.[1] === id && (!only || m[2] === only)
      ? [{ url, subset: m[2], weight: m[3], style: m[4] }] : []
  })
  const css = await Promise.all(faces.map(async ({ url, subset, weight, style }) => {
    const res = await fetch(url)
    if (!res.ok) throw new Error(`font file ${url}: ${res.status}`)
    const src = URL.createObjectURL(await res.blob())
    return `@font-face { font-family: "${family(id)}"; font-weight: ${weight}; font-style: ${style};
      font-display: swap; src: url("${src}") format("woff2"); unicode-range: ${RANGES[subset]} }`
  }))
  return css.join('\n')
}

const loaded = new Map() // id -> promise; the blob URLs live as long as the app

/** Resolves to { css, stack }: the @font-face rules and the font-family value. */
export function loadFont(id) {
  if (!loaded.has(id)) {
    const { generic, hebrew } = FONTS.find(f => f.id === id)
    const promise = Promise.all([faceCSS(id), hebrew ? faceCSS(hebrew, 'hebrew') : ''])
      .then(css => ({
        css: css.join('\n'),
        stack: [id, hebrew].filter(Boolean).map(f => `"${family(f)}"`).join(', ') + `, ${generic}`,
      }))
    promise.catch(() => loaded.delete(id)) // let a later attempt retry
    loaded.set(id, promise)
  }
  return loaded.get(id)
}
