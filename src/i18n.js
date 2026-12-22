// Tiny i18n for the app shell. To add a language: copy src/i18n/en.js,
// translate it, and register it in LANGUAGES (tests/check_i18n.mjs verifies
// the keys). Book content direction is handled by the engines, not here.

import en from './i18n/en.js'
import he from './i18n/he.js'

export const LANGUAGES = { en, he }

/** Saved choice, else the browser's language, else English. */
export const uiLang = () => {
  const saved = localStorage.getItem('everyread-ui-lang')
  if (Object.hasOwn(LANGUAGES, saved ?? '')) return saved
  const nav = (navigator.language || 'en').split('-')[0].toLowerCase()
  return Object.hasOwn(LANGUAGES, nav) ? nav : 'en'
}
export const setUiLang = code => localStorage.setItem('everyread-ui-lang', code)

export const t = key => LANGUAGES[uiLang()].strings[key] ?? en.strings[key] ?? key

/** Counted/parameterized strings: tf('backed_up', 3) */
export const tf = (key, ...args) => t(key)(...args)

/** Dates and times in the UI language. */
export const fmtDate = ms => new Date(ms).toLocaleDateString(dateLocale())
export const fmtDateTime = ms => new Date(ms).toLocaleString(dateLocale())
// keep the browser's regional format when it already matches the UI language
const dateLocale = () =>
  navigator.language?.split('-')[0].toLowerCase() === uiLang() ? navigator.language : uiLang()

/** Apply to the static shell: direction + translated data-i18n* elements. */
export function applyUiLang() {
  const root = document.documentElement
  root.lang = uiLang()
  root.dir = LANGUAGES[uiLang()].dir
  const each = (attr, fn) => {
    for (const el of document.querySelectorAll(`[${attr}]`)) fn(el, t(el.getAttribute(attr)))
  }
  each('data-i18n', (el, s) => { el.textContent = s })
  each('data-i18n-html', (el, s) => { el.innerHTML = s }) // our own constants only
  each('data-i18n-ph', (el, s) => { el.placeholder = s })
  each('data-i18n-title', (el, s) => { el.title = s })
  each('data-i18n-aria', (el, s) => { el.setAttribute('aria-label', s) })
}
