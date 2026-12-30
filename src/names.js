// Titles and authors as plain text. foliate-js gives a string, a map by
// language ({ en: '…', ja: '…' }), or for people an object { name, sortAs, … }
// — one, or an array of several.

export const textOf = x =>
  typeof x === 'string' ? x
    : x && typeof x === 'object' ? textOf(Object.values(x)[0]) : ''

const personText = x => textOf(x && typeof x === 'object' && 'name' in x ? x.name : x)

export const authorText = x =>
  (Array.isArray(x) ? x : [x]).map(personText).filter(Boolean).join(', ')

// What programs write as a PDF's title when nobody gave it one
const JUNK_TITLES = [
  /^untitled/i,
  /^(document|doc|presentation|powerpoint presentation|slide|book|title)[\s\d._-]*$/i,
  /^microsoft (office )?(word|excel|powerpoint|publisher)\b/i,
  /\.(docx?|dotx?|rtf|odt|pages|pptx?|odp|key|xlsx?|ods|pdf|ps|eps|indd|qxd|pmd|tex|dvi|txt|html?)$/i,
]

/** The title a PDF gives itself, or null when it says nothing. */
export function pdfTitle(x) {
  const title = textOf(x).replace(/[\s\0]+/g, ' ').trim()
  return /\p{L}/u.test(title) && !JUNK_TITLES.some(re => re.test(title)) ? title : null
}
