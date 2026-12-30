// How words are said by read aloud, as corrected by the reader: { word: spoken }.
// Hebrew is written without vowels, so a voice can only guess at names.

const HEBREW = /^[א-ת]/
// "and", "the", "in", "to", "from"… are written as part of the next word
const PREFIX = '[והבלכמש]{1,2}'
// not inside a longer word, nor inside an acronym or a name with a geresh
const START = '(?<![\\p{L}\\p{M}\\p{N}]|[א-ת][\'"’׳״])'
const END = '(?![\\p{L}\\p{M}\\p{N}]|[\'"’׳״][א-ת])'

/** Words are compared without vowel marks and case. */
const plain = word => word.normalize('NFC').replace(/\p{M}/gu, '').toLowerCase()

const escape = s => s.replace(/[\\^$.*+?()[\]{}|\/-]/g, '\\$&')
const anyMarks = word => [...plain(word)].map(c => escape(c) + '\\p{M}*').join('')

/** The one word that is selected, without the punctuation around it, or null. */
export function wordOf(text) {
  const word = text.trim()
    .replace(/^[^\p{L}\p{N}]+/u, '')
    .replace(/[^\p{L}\p{M}\p{N}]+$/u, end => /^['’׳]/.test(end) && HEBREW.test(text.trim()) ? end[0] : '')
  return /\p{L}/u.test(word) && !/\s/.test(word) && word.length <= 40 ? word : null
}

/** The word a correction is stored under, itself or without its prefix; or null. */
export function findFix(word, fixes) {
  const keys = Object.keys(fixes ?? {})
  const target = plain(word)
  return keys.find(k => plain(k) === target)
    ?? keys.find(k => HEBREW.test(k) && new RegExp(`^${PREFIX}${escape(plain(k))}$`).test(target))
    ?? null
}

/** The text as it should be spoken. */
export function sayAs(text, fixes) {
  // longest first; a word with its own correction comes before prefix + word
  const keys = Object.keys(fixes ?? {}).sort((a, b) => b.length - a.length)
  if (!keys.length) return text
  const spoken = new Map(keys.map(k => [plain(k), fixes[k]]))
  const hebrew = keys.filter(k => HEBREW.test(k))
  const exact = `(?<word>${keys.map(anyMarks).join('|')})`
  const prefixed = hebrew.length ? `|(?<prefix>${PREFIX})(?<rest>${hebrew.map(anyMarks).join('|')})` : ''
  return text.normalize('NFC').replace(new RegExp(`${START}(?:${exact}${prefixed})${END}`, 'giu'), (match, ...args) => {
    const { word, prefix = '', rest } = args.at(-1)
    return prefix + (spoken.get(plain(word ?? rest)) ?? word ?? rest)
  })
}
