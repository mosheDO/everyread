// Titles and authors as plain text. foliate-js gives a string, a map by
// language ({ en: '…', ja: '…' }), or for people an object { name, sortAs, … }
// — one, or an array of several.

export const textOf = x =>
  typeof x === 'string' ? x
    : x && typeof x === 'object' ? textOf(Object.values(x)[0]) : ''

const personText = x => textOf(x && typeof x === 'object' && 'name' in x ? x.name : x)

export const authorText = x =>
  (Array.isArray(x) ? x : [x]).map(personText).filter(Boolean).join(', ')
