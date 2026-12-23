// Google Drive client — pure front-end (no backend of ours).
// Auth: Google Identity Services token flow (drive.file scope — the app can
// only touch files it created). REST: the official Drive v3 endpoints, which
// are CORS-enabled. Nothing ever passes through a server we control.

import { getClientId } from './config.js'
import { t } from './i18n.js'

const GIS_SRC = 'https://accounts.google.com/gsi/client'
const API_ROOT = 'https://www.googleapis.com/drive/v3'
const UPLOAD_ROOT = 'https://www.googleapis.com/upload/drive/v3'
const FOLDER_MIME = 'application/vnd.google-apps.folder'
const DRIVE_SCOPE = 'https://www.googleapis.com/auth/drive.file'
const SCOPES = `${DRIVE_SCOPE} email profile`

let gisLoading = null
const loadGis = () => {
  if (window.google?.accounts?.oauth2) return Promise.resolve()
  if (gisLoading) return gisLoading
  gisLoading = new Promise((resolve, reject) => {
    const s = document.createElement('script')
    s.src = GIS_SRC
    s.onload = () => resolve()
    s.onerror = () => {
      gisLoading = null // offline just now: the next attempt loads it again
      s.remove()
      reject(new Error(t('err_google_load')))
    }
    document.head.append(s)
  })
  return gisLoading
}

/** Load Google's script ahead of the tap: a browser only lets a window open
 *  shortly after one. */
export const preloadGis = () => { if (getClientId()) loadGis().catch(() => {}) }

// the current access token, kept in memory only
let cached = null // { token, expiresAt }
let askAgain = false // show Google's permission screen even if it knows us

/** Forget the token (sign-out). */
export const forgetToken = () => { cached = null }

const finalError = message => Object.assign(new Error(message), { final: true })

/** Whether a sync can run without opening a Google window (which needs a tap),
 *  with a few minutes to spare so that it can also finish. */
const SPARE = 5 * 60 * 1000
export const hasToken = () => !!cached && Date.now() < cached.expiresAt - SPARE

/** A usable access token: the current one, else a silent refresh while the
 *  user has a live Google session, else the consent screen. `spare`: renew it
 *  already when it has only minutes left. */
export async function ensureToken({ spare = false } = {}) {
  if (spare ? hasToken() : cached && Date.now() < cached.expiresAt) return cached.token
  const renewing = !!cached
  try { return await requestToken(askAgain) }
  catch (e) {
    // in the middle of a backup there is no tap that lets a window open
    if (e.popup && renewing) throw finalError(t('err_google_expired'))
    if (e.final) throw e // the user's answer, or no window: don't open another
    return requestToken(true)
  }
}

/** Promise-based access token via GIS. `interactive` shows the account
 *  chooser; otherwise silent re-consent while the user has a live session. */
async function requestToken(interactive = true) {
  const clientId = getClientId()
  if (!clientId) throw finalError(t('err_google_config'))
  await loadGis()
  return new Promise((resolve, reject) => {
    const client = window.google.accounts.oauth2.initTokenClient({
      client_id: clientId,
      scope: SCOPES,
      prompt: interactive ? 'consent' : '',
      callback: res => {
        // Google lets people sign in with the Drive box left unticked
        const refused = res?.error === 'access_denied'
          || (!res?.error && !(res?.scope ?? '').split(' ').includes(DRIVE_SCOPE))
        if (refused) {
          askAgain = true
          return reject(finalError(t('err_google_scope')))
        }
        if (res.error) return reject(new Error(res.error))
        askAgain = false
        // dropped a minute early, so it can't expire between check and use
        cached = { token: res.access_token,
          expiresAt: Date.now() + ((Number(res.expires_in) || 0) - 60) * 1000 }
        resolve(res.access_token)
      },
      // the window was closed or blocked: `callback` is never called then
      error_callback: () =>
        reject(Object.assign(finalError(t('err_google_popup')), { popup: true })),
    })
    client.requestAccessToken()
  })
}

/** An authorized request. The token is looked up every time, so a backup
 *  longer than its lifetime goes on with a new one. */
async function driveFetch(url, { method = 'GET', headers = {}, body } = {}) {
  const send = async () => fetch(url, {
    method, body, headers: { ...headers, Authorization: `Bearer ${await ensureToken()}` },
  })
  let res = await send()
  if (res.status === 401) { // no longer accepted: once more with a new one
    if (cached) cached.expiresAt = 0
    res = await send()
  }
  if (!res.ok) {
    let detail = ''
    try { detail = (await res.json())?.error?.message ?? '' } catch { /* not json */ }
    throw new Error(`Drive API ${res.status}: ${detail}`)
  }
  return res
}

/** Find a file/folder by name (in a parent, or app-wide). */
export async function findFile(name, parent = null) {
  let q = `name='${name}' and trashed=false`
  if (parent) q += ` and '${parent}' in parents`
  const res = await driveFetch(
    `${API_ROOT}/files?q=${encodeURIComponent(q)}&fields=files(id,name,mimeType)&pageSize=1`)
  const { files } = await res.json()
  return files?.[0] ?? null
}

/** Find-or-create a folder. Returns its id. */
export async function ensureFolder(name, parent = null) {
  const found = await findFile(name, parent)
  if (found) return found.id
  const res = await driveFetch(`${API_ROOT}/files`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      name, mimeType: FOLDER_MIME,
      ...(parent ? { parents: [parent] } : {}),
    }),
  })
  const { id } = await res.json()
  return id
}

/** List the (id, name, size) of a folder's children. */
export async function listChildren(folderId) {
  const q = `'${folderId}' in parents and trashed=false`
  const res = await driveFetch(
    `${API_ROOT}/files?q=${encodeURIComponent(q)}&fields=files(id,name,size)&pageSize=1000`)
  const { files } = await res.json()
  return files ?? []
}

/** Create or update a file with binary content (multipart upload).
 *  Returns the file id. */
export async function uploadFile(name, mime, blob, { parentId, existingId } = {}) {
  const boundary = 'everyread' + Date.now()
  // Drive rejects `parents` in an update: the file stays where it is
  const meta = JSON.stringify({ name, ...(parentId && !existingId ? { parents: [parentId] } : {}) })
  const head = `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${meta}\r\n`
    + `--${boundary}\r\nContent-Type: ${mime}\r\n\r\n`
  const tail = `\r\n--${boundary}--`
  const body = new Blob([head, blob, tail])
  const url = existingId
    ? `${UPLOAD_ROOT}/files/${existingId}?uploadType=multipart`
    : `${UPLOAD_ROOT}/files?uploadType=multipart`
  const res = await driveFetch(url, {
    method: existingId ? 'PATCH' : 'POST',
    headers: { 'Content-Type': `multipart/related; boundary=${boundary}` },
    body,
  })
  const { id } = await res.json()
  return id
}

/** Move a file to Drive's trash (Google empties it after 30 days). */
export async function trashFile(id) {
  await driveFetch(`${API_ROOT}/files/${id}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ trashed: true }),
  })
}

/** Download a file's content as a Blob. */
export async function downloadFile(id) {
  const res = await driveFetch(`${API_ROOT}/files/${id}?alt=media`)
  return res.blob()
}

/** The signed-in user's email (via the userinfo endpoint). */
export async function getUserEmail() {
  const res = await fetch('https://www.googleapis.com/oauth2/v3/userinfo',
    { headers: { Authorization: `Bearer ${await ensureToken()}` } })
  if (!res.ok) return null
  const { email } = await res.json()
  return email ?? null
}
