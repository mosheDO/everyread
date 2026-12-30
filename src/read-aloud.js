// Read aloud (reflowable formats): speaks the book sentence by sentence with the
// browser's speechSynthesis, from the page in view into the next chapters.

import { icon } from './icons.js'
import { t } from './i18n.js'
import { sayAs } from './say-as.js'

const listenBtn = document.getElementById('listen-btn')
const voiceSelect = document.getElementById('voice-select')

// Android writes "he_IL", or "iw" for Hebrew.
const langTag = l => (l ?? '').replaceAll('_', '-').toLowerCase().replace(/^iw\b/, 'he')
export const langBase = l => langTag(l).split('-')[0]
const voiceKey = lang => `everyread-voice-${langBase(lang)}`

/** Voices for a language: the same region first, and those on the device before
 *  online ones. */
function voicesFor(lang) {
  const score = v => (v.localService ? 2 : 0) + (langTag(v.lang) === langTag(lang) ? 1 : 0)
  return (globalThis.speechSynthesis?.getVoices?.() ?? [])
    .filter(v => langBase(v.lang) === langBase(lang))
    .sort((a, b) => score(b) - score(a))
}
/** The voice the reader chose for this language, else the best one. */
function pickVoice(lang) {
  const voices = voicesFor(lang), chosen = localStorage.getItem(voiceKey(lang))
  return voices.find(v => v.voiceURI === chosen) ?? voices[0] ?? null
}
// Browsers may load the list of voices only when it is first asked for.
async function voicesReady() {
  for (let i = 0; i < 10 && !speechSynthesis.getVoices?.().length; i++)
    await new Promise(r => setTimeout(r, 100))
}

// tts.js yields SSML per block: <speak>…<mark name="n"/>…</speak>, with a mark
// before each sentence. Split on marks so each utterance highlights its text
// while spoken.
function parseSSML(ssml) {
  const doc = new DOMParser().parseFromString(ssml, 'application/xml')
  if (doc.querySelector('parsererror')) return []
  const segments = []
  let current = { mark: null, text: '' }
  const walk = node => {
    for (const child of node.childNodes) {
      if (child.nodeType === 3 || child.nodeType === 4) { current.text += child.nodeValue; continue }
      if (child.localName === 'mark') {
        if (current.text.trim()) segments.push(current)
        current = { mark: child.getAttribute('name'), text: '' }
        continue
      }
      walk(child)
      if (child.localName === 'break') current.text += ' '
    }
  }
  walk(doc.documentElement)
  if (current.text.trim()) segments.push(current)
  return segments
}

/** @param getEngine the open book's engine, or null
 *  @param getWordFixes how the reader wants words of this book said
 *  @param onNoVoice (lang) there is no voice for the book's language */
export function createReadAloud({ getEngine, getWordFixes, onNoVoice }) {
  let playing = false
  // Every start and stop begins a new run. A cancelled utterance reports its end
  // late, maybe after the next start: callbacks of an older run do nothing.
  let run = 0
  let utterance = null // kept: Chrome may drop an unreferenced one before 'end'

  const spokenLang = () => getEngine()?.getSpokenLanguage?.() || navigator.language

  function refreshLabels() {
    listenBtn.replaceChildren(icon(playing ? 'pause' : 'play'))
    listenBtn.classList.toggle('playing', playing)
    listenBtn.title = playing ? t('stop_reading') : t('read_aloud')
    listenBtn.setAttribute('aria-label', listenBtn.title)
  }

  function stop() {
    playing = false
    run++
    utterance = null
    refreshLabels()
    getEngine()?.clearSpoken?.()
    try { speechSynthesis?.cancel?.() } catch { /* noop */ }
  }

  function failed(e, mine) {
    console.error('everyread: TTS failed', e)
    if (mine === run) stop()
  }

  // Speak from the current page onward, then follow into the next chapters until
  // stopped. After a pause on the same page: from the interrupted sentence.
  async function start() {
    const engine = getEngine()
    if (!engine?.initTTS) return
    if (!('speechSynthesis' in window)) {
      alert(t('no_tts'))
      return
    }
    const mine = ++run
    playing = true
    refreshLabels()
    try {
      await Promise.all([engine.initTTS(), voicesReady()])
      if (mine === run) speakBlock(engine.speakFromPage(), mine)
    } catch (e) { failed(e, mine) }
  }

  function speakBlock(ssml, mine) {
    if (mine !== run) return
    const segments = parseSSML(ssml ?? '')
    if (!segments.length) return nextBlock(mine)
    const tts = getEngine().getTTS()
    const lang = spokenLang()
    const voice = pickVoice(lang)
    // the browser would take a voice of another language
    if (!voice && speechSynthesis.getVoices?.().length) {
      stop()
      return onNoVoice(lang)
    }
    let i = 0
    const speakSegment = () => {
      if (mine !== run) return
      const seg = segments[i]
      if (!seg) return nextBlock(mine)
      const u = utterance = new SpeechSynthesisUtterance(sayAs(seg.text, getWordFixes()))
      u.lang = lang
      if (voice) u.voice = voice
      u.onstart = () => {
        if (mine !== run || !seg.mark) return
        try { tts?.setMark(seg.mark) } catch { /* noop */ }
      }
      u.onend = () => { i++; speakSegment() }
      // going on would leaf through the book in silence, e.g. without a voice
      u.onerror = e => {
        if (mine !== run) return
        console.warn('everyread: speech failed', e.error)
        stop()
      }
      try { speechSynthesis.speak(u) } catch { return stop() }
      // headless/browsers with no voices never fire onend — don't hang forever
      if (!speechSynthesis.getVoices?.().length) {
        setTimeout(() => {
          if (mine === run && !speechSynthesis.speaking && !speechSynthesis.pending) stop()
        }, 2500)
      }
    }
    speakSegment()
  }

  // block list exhausted → next block, crossing sections when needed
  async function nextBlock(mine) {
    if (mine !== run) return
    const engine = getEngine()
    try {
      const tts = engine.getTTS()
      const next = tts?.next()
      if (next) return speakBlock(next, mine)
      // End of the chapter. Not a page turn: its last sentence may go on over
      // more pages, and the chapter would start again.
      await engine.nextSection()
      if (mine !== run) return
      await engine.initTTS()
      if (mine !== run) return
      const fresh = engine.getTTS()
      if (!fresh || fresh === tts) return stop() // end of the book
      speakBlock(fresh.start(), mine)
    } catch (e) { failed(e, mine) }
  }

  /** Say one text by itself, to hear how it sounds. */
  async function sayOnce(text) {
    if (!('speechSynthesis' in window)) return alert(t('no_tts'))
    stop()
    const mine = run
    await voicesReady()
    if (mine !== run) return
    const lang = spokenLang(), voice = pickVoice(lang)
    if (!voice) return onNoVoice(lang)
    const u = utterance = new SpeechSynthesisUtterance(text)
    u.lang = lang
    u.voice = voice
    speechSynthesis.speak(u)
  }

  // ---- the voice menu (Aa tab) ----
  function fillVoices() {
    const lang = spokenLang(), voices = getEngine()?.initTTS ? voicesFor(lang) : []
    document.getElementById('voice-row').hidden = !voices.length
    if (!voices.length) return
    voiceSelect.replaceChildren(new Option(t('voice_auto'), ''), ...voices.map(v =>
      new Option(v.localService ? v.name : `${v.name} · ${t('voice_online')}`, v.voiceURI)))
    const chosen = localStorage.getItem(voiceKey(lang))
    voiceSelect.value = voices.some(v => v.voiceURI === chosen) ? chosen : ''
    document.getElementById('voice-note').hidden = pickVoice(lang).localService
  }
  voiceSelect.addEventListener('change', () => {
    const key = voiceKey(spokenLang())
    if (voiceSelect.value) localStorage.setItem(key, voiceSelect.value)
    else localStorage.removeItem(key)
    fillVoices()
    if (playing) { stop(); start() } // the same sentence again
  })
  globalThis.speechSynthesis?.addEventListener?.('voiceschanged', () => {
    if (!document.getElementById('sheet-tab-settings').hidden) fillVoices()
  })

  listenBtn.addEventListener('click', () => (playing ? stop() : start()))

  return { isPlaying: () => playing, stop, sayOnce, spokenLang, fillVoices, refreshLabels }
}
