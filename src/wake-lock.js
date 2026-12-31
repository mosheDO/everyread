// Keeps the screen on while someone is reading: a page can take minutes without
// a touch, longer than most phones wait. After IDLE_MS with no sign of the
// reader the phone's own timeout takes over again.

const IDLE_MS = 10 * 60 * 1000

/** @param busy true while the book reads itself aloud (no touches expected) */
export function createWakeLock({ busy }) {
  let reading = false // a book is open
  let awake = false   // ...and the reader was active lately
  let lock = null, pending = false, timer = null

  async function acquire() {
    if (lock || pending || document.visibilityState !== 'visible') return
    pending = true
    try {
      const got = await navigator.wakeLock.request('screen')
      // the system also releases it, e.g. when the app is hidden
      got.addEventListener('release', () => { if (lock === got) lock = null })
      lock = got
    } catch { /* unsupported, or refused (battery saver): the phone decides */ }
    pending = false
    if (!awake) release()
  }
  function release() {
    lock?.release().catch(() => {})
    lock = null
  }
  function idle() {
    if (busy()) return active()
    awake = false
    release()
  }
  /** A sign of the reader: start the wait over. */
  function active() {
    if (!reading) return
    awake = true
    clearTimeout(timer)
    timer = setTimeout(idle, IDLE_MS)
    acquire()
  }

  for (const type of ['pointerdown', 'touchstart', 'keydown', 'wheel'])
    window.addEventListener(type, active, { capture: true, passive: true })
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') active()
  })
  return {
    active,
    /** The reader fell asleep: until the next sign of them the phone decides. */
    rest() {
      awake = false
      clearTimeout(timer)
      release()
    },
    start() { reading = true; active() },
    stop() {
      reading = awake = false
      clearTimeout(timer)
      release()
    },
  }
}
