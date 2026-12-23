// The phone's Back button: closes what is open instead of leaving the app.
//
// Two mechanisms, because neither is enough alone:
//  - A history entry. Chrome on Android skips entries added without a touch
//    (a book reopened at launch, or right after another Back) and exits.
//  - CloseWatcher, made for this button: needs no touch, but may only be asked
//    while the focus is in the app's own document, not in the book's iframe.
// So: before any touch the watcher answers; once the book has been touched the
// history entry counts.

const STATE = 'reader'

/** @param onBack closes the top layer
 *  @param isOpen whether anything is left that Back should close
 *  Returns sync(): call it whenever something opened or closed. */
export function handleBack({ onBack, isOpen }) {
  let watcher = null
  let entry = history.state?.everyread === STATE // left over from a reload
  let leaving = false // our own history.back() is on its way

  const back = () => {
    // focus out of the book, so that the watcher gets the next Back
    document.activeElement?.blur?.()
    onBack()
    sync()
  }

  function sync() {
    if (isOpen()) {
      if (!entry) {
        history.pushState({ everyread: STATE }, '')
        entry = true
      }
      // never more than one: Chrome closes watchers made without a touch together
      if (!watcher && globalThis.CloseWatcher) {
        watcher = new CloseWatcher()
        watcher.onclose = () => { watcher = null; back() }
      }
      return
    }
    if (watcher) {
      watcher.onclose = null
      watcher.destroy()
      watcher = null
    }
    if (entry) {
      entry = false
      leaving = true
      history.back()
    }
  }

  window.addEventListener('popstate', () => {
    if (leaving) {
      leaving = false
      // something opened before this arrived: it took the new entry away
      if (entry) history.pushState({ everyread: STATE }, '')
      return
    }
    if (!entry) return
    entry = false
    if (isOpen()) back()
  })
  return sync
}
