// Counts how many devices open the app, with GoatCounter: one request a day
// that says "opened". No script of theirs is loaded, and nothing about the
// library is ever sent. Without a site code (config.js) this does nothing.

import { getCounterCode } from './config.js'

const OFF = 'everyread-count-visits' // '0' = the reader turned it off
const LAST_DAY = 'everyread-visit-counted'

export const countsVisits = () => localStorage.getItem(OFF) !== '0'
export const setCountsVisits = on => localStorage.setItem(OFF, on ? '1' : '0')

const today = () => {
  const d = new Date()
  return `${d.getFullYear()}-${d.getMonth() + 1}-${d.getDate()}`
}

/** The page that linked here, without its query; '' for our own pages. */
const referringPage = () =>
  document.referrer.startsWith(location.origin) ? '' : document.referrer.split(/[?#]/)[0]

let sending = false

/** Safe to call often: sends at most once a day, and again only if that failed. */
export async function countVisit() {
  const code = getCounterCode()
  const day = today()
  if (!code || !countsVisits() || sending || localStorage.getItem(LAST_DAY) === day) return
  sending = true
  try {
    const installed = matchMedia('(display-mode: standalone)').matches || navigator.standalone
    const query = new URLSearchParams({ p: installed ? '/everyread/installed' : '/everyread/' })
    const from = referringPage()
    if (from) query.set('r', from)
    query.set('rnd', Math.random().toString(36).slice(2)) // never from a cache
    await fetch(`https://${code}.goatcounter.com/count?${query}`,
      { mode: 'no-cors', credentials: 'omit', referrerPolicy: 'no-referrer', keepalive: true })
    localStorage.setItem(LAST_DAY, day)
  } catch { /* offline or blocked: tried again when the app is next shown or online */ }
  finally { sending = false }
}
