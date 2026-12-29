// Translation, free and on the device where possible:
//   1. a translation of the same text made before (IndexedDB)
//   2. the browser's built-in translator (Chrome's Translator API): on-device,
//      unlimited, offline once the language pack is there
//   3. MyMemory, online: 5000 characters a day, 500 bytes per request — enough
//      for single sentences, never for whole pages
// Which of 2/3 is used is decided by engineFor() alone. A failing on-device
// translation is reported, never quietly sent online instead: the reader was
// told that nothing leaves the device.

import * as db from './db.js'

export const TRANSLATE_LANGS = [
  'he', 'en', 'es', 'fr', 'de', 'ru', 'ar', 'pt', 'it', 'nl', 'pl', 'tr',
]
const TARGET_KEY = 'everyread-translate-target'
export const translateTarget = () => {
  const saved = localStorage.getItem(TARGET_KEY)
  if (TRANSLATE_LANGS.includes(saved)) return saved
  const nav = (navigator.language || 'en').split('-')[0].toLowerCase()
  return TRANSLATE_LANGS.includes(nav) ? nav : 'en'
}
export const setTranslateTarget = code => localStorage.setItem(TARGET_KEY, code)

/** 'en-US' → 'en'; null when the tag names no single language. */
const declaredLang = tag => {
  const base = (tag ?? '').split('-')[0].toLowerCase()
  return ['', 'und', 'mul', 'zxx'].includes(base) ? null : base
}
/** Books that don't say are taken to be English. */
export const baseLang = tag => declaredLang(tag) ?? 'en'

/** kind: 'limit' (daily quota used up) | 'same' (already in the target language)
 *  | 'offline' (service out of reach) | 'failed' */
export class TranslateError extends Error {
  constructor(kind, cause) {
    super(`translate: ${kind}`, { cause })
    this.kind = kind
  }
}

// ---------- built-in translator ----------

const translators = new Map() // 'en|he' → Promise<Translator>
const onDevice = new Set()    // pairs this device was seen to translate

// some browsers have these APIs but never answer
const inTime = promise => Promise.race([promise,
  new Promise((_, reject) => setTimeout(reject, 3000, new Error('no answer')))])

/** 'ready' | 'download' (needs a language pack first) | 'none' */
export async function deviceStatus(src, tgt) {
  const key = `${src}|${tgt}`
  if (translators.has(key)) return 'ready'
  try {
    const a = await inTime(globalThis.Translator?.availability({ sourceLanguage: src, targetLanguage: tgt }))
    if (a === 'available') onDevice.add(key)
    else onDevice.delete(key)
    return a === 'available' ? 'ready'
      : a === 'downloadable' || a === 'downloading' ? 'download' : 'none'
  } catch { return onDevice.has(key) ? 'ready' : 'none' } // a slow answer sends nothing online
}

/** Get the built-in translator, downloading its language pack if needed (the
 *  browser allows that only right after a tap). onProgress: 0..1 */
export function prepareDevice(src, tgt, onProgress) {
  const key = `${src}|${tgt}`
  if (!translators.has(key)) {
    const made = (async () => globalThis.Translator.create({
      sourceLanguage: src, targetLanguage: tgt,
      monitor: m => m.addEventListener('downloadprogress', e => onProgress?.(e.loaded)),
    }))()
    translators.set(key, made)
    made.catch(() => translators.delete(key))
  }
  return translators.get(key)
}

/** Who will translate right now: 'device' | 'online' */
export const engineFor = async (src, tgt) =>
  await deviceStatus(src, tgt) === 'ready' ? 'device' : 'online'

/** The language of a selected text: the book's, unless the book doesn't say or
 *  claims the target language (the selection may still be a foreign phrase).
 *  Then the browser's detector decides, on the device; null = it can't tell,
 *  leave it to the online service. */
export async function sourceOf(text, bookTag, tgt) {
  const declared = declaredLang(bookTag)
  if (declared && declared !== tgt) return declared
  try {
    if (await inTime(globalThis.LanguageDetector?.availability()) === 'available') {
      const [best] = await (await globalThis.LanguageDetector.create()).detect(text)
      if (best?.confidence >= .7) return baseLang(best.detectedLanguage)
    }
  } catch { /* no detector */ }
  // where this device translates the book, its text is not sent online
  const assumed = baseLang(bookTag)
  return assumed !== tgt && await engineFor(assumed, tgt) === 'device' ? assumed : null
}

// ---------- MyMemory ----------

const API = 'https://api.mymemory.translated.net/get'
const MAX_BYTES = 500
const bytes = s => new TextEncoder().encode(s).length

/** Cut text into requests: at clause marks if possible, else between words. */
export function splitForRequest(text, max = MAX_BYTES) {
  if (bytes(text) <= max) return [text]
  const parts = []
  let part = ''
  const add = piece => {
    if (bytes(part + piece) <= max) { part += piece; return }
    if (part.trim()) parts.push(part.trim())
    part = ''
    if (bytes(piece) <= max) { part = piece; return }
    const smaller = piece.match(/\S+\s*/g) ?? []
    // a single endless "word": by character
    for (const p of smaller.length > 1 ? smaller : [...piece]) add(p)
  }
  for (const clause of text.match(/[^,;:.!?—]+[,;:.!?—]*\s*|[,;:.!?—]+\s*/g) ?? [text]) add(clause)
  if (part.trim()) parts.push(part.trim())
  return parts
}

// the service answers with HTML entities now and then
const decodeEntities = s =>
  new DOMParser().parseFromString(s.replaceAll('<', '&lt;'), 'text/html').documentElement.textContent

async function translateOnline(text, src, tgt) {
  const out = []
  for (const part of splitForRequest(text)) {
    const res = await fetch(`${API}?q=${encodeURIComponent(part)}`
      + `&langpair=${encodeURIComponent((src ?? 'Autodetect') + '|' + tgt)}`)
      .catch(e => { throw new TranslateError('offline', e) })
    const data = await res.json().catch(() => null)
    const translated = data?.responseData?.translatedText
    if (res.status === 429 || +data?.responseStatus === 429 || data?.quotaFinished === true
      || /^MYMEMORY WARNING/i.test(translated ?? '')) throw new TranslateError('limit')
    if (/DISTINCT LANGUAGES/i.test(data?.responseDetails ?? '')) throw new TranslateError('same')
    if (!res.ok || +data?.responseStatus !== 200 || !translated) throw new TranslateError('failed')
    out.push(decodeEntities(translated))
    src ??= declaredLang(data.responseData.detectedLanguage)
  }
  return { out: out.join(' '), src }
}

// ---------- the one way in ----------

/** Resolves to { out, src, via: 'saved' | 'device' | 'online' }.
 *  src: null = unknown, the online service detects it (and may name it).
 *  online: false = never send this text anywhere. */
export async function translate(text, { src, tgt, bookId, online = true }) {
  if (src === tgt) throw new TranslateError('same')
  const what = { text, src, tgt, bookId }
  const saved = await db.getTranslation(what).catch(() => null)
  if (saved) return { out: saved, src, via: 'saved' }
  const via = src ? await engineFor(src, tgt) : 'online'
  if (via === 'online' && !online) throw new TranslateError('failed')
  let out
  try {
    if (via === 'device') out = await (await prepareDevice(src, tgt)).translate(text)
    else ({ out, src } = await translateOnline(text, src, tgt))
  } catch (e) {
    throw e instanceof TranslateError ? e : new TranslateError('failed', e)
  }
  if (!out?.trim()) throw new TranslateError('failed')
  await db.saveTranslation({ ...what, out }).catch(() => {})
  return { out, src, via }
}
