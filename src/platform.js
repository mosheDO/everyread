// Which way of opening a book from another app this device has. Phones do not
// list web apps under "Open with": Android can share to the installed app, and
// an iPhone or iPad can only add books from inside it. Also: how to add a voice
// for read aloud, which every system keeps somewhere else.

import { t, tf } from './i18n.js'

const ua = navigator.userAgent
const isAndroid = /Android/i.test(ua)
// an iPad says it is a Mac, but no Mac has a touch screen
const isIOS = /iPhone|iPad|iPod/.test(ua) || (/Macintosh/.test(ua) && navigator.maxTouchPoints > 1)

/** The hint for this device; null on a computer. */
export function openHint() {
  if (isIOS) return t('open_hint_ios')
  if (!isAndroid) return null
  return matchMedia('(display-mode: standalone)').matches
    ? t('open_hint_android') : t('open_hint_android_browser')
}

/** The steps that add a voice for a language (its name) on this device. */
export function voiceSteps(lang) {
  if (isIOS) return tf('voice_steps_ios', lang)
  if (isAndroid) return tf('voice_steps_android', lang)
  if (/Windows/.test(ua)) return tf('voice_steps_windows', lang)
  if (/Macintosh/.test(ua)) return tf('voice_steps_mac', lang)
  return tf('voice_steps_other', lang)
}
