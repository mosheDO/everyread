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
const SCOPES = 'https://www.googleapis.com/auth/drive.file email profile'

let gisLoading = null
const loadGis = () => {
  if (window.google?.accounts?.oauth2) return Promise.resolve()
  if (gisLoading) return gisLoading
  gisLoading = new Promise((resolve, reject) => {
    const s = document.createElement('script')
    s.src = GIS_SRC
    s.onload = () => resolve()
    s.onerror = () => reject(new Error(t('err_google_load')))
    document.head.append(s)
  })
  return gisLoading
}

// the current access token, kept in memory only
let cached = null // { token, expiresAt }

/** Forget the token (sign-out, or Google no longer accepts it). */
export const forgetToken = () => { cached = null }

/** A usable access token: the current one, else a silent refresh while the
 *  user has a live Google session, else the consent screen. */
export async function ensureToken() {
  if (cached && Date.now() < cached.expiresAt) return cached.token
  try { return await requestToken(false) }
  catch (e) {
    if (e.popup) throw e // closed or blocked: don't open another one
    return requestToken(true)
  }
}

/** Promise-based access token via GIS. `interactive` shows the account
 *  chooser; otherwise silent re-consent while the user has a live session. */
async function requestToken(interactive = true) {
  const clientId = getClientId()
  if (!clientId) throw new Error(t('err_google_config'))
  await loadGis()
  return new Promise((resolve, reject) => {
    const client = window.google.accounts.oauth2.initTokenClient({
      client_id: clientId,
      scope: SCOPES,
      prompt: interactive ? 'consent' : '',
      callback: res => {
        if (res?.error) return reject(new Error(res.error))
        // dropped a minute early, so it can't expire between check and use
        cached = { token: res.access_token,
          expiresAt: Date.now() + ((Number(res.expires_in) || 0) - 60) * 1000 }
        resolve(res.access_token)
      },
      // the window was closed or blocked: `callback` is never called then
      error_callback: () =>
        reject(Object.assign(new Error(t('err_google_popup')), { popup: true })),
    })
    client.requestAccessToken()
  })
}

async function driveFetch(url, { method = 'GET', headers = {}, body } = {}) {
  const res = await fetch(url, {
    method, headers, body,
  })
  if (!res.ok) {
    if (res.status === 401) forgetToken()
    let detail = ''
    try { detail = (await res.json())?.error?.message ?? '' } catch { /* not json */ }
    throw new Error(`Drive API ${res.status}: ${detail}`)
  }
  return res
}

const authHeaders = token => ({ Authorization: `Bearer ${token}` })

/** Find a file/folder by name (in a parent, or app-wide). */
export async function findFile(token, name, parent = null) {
  let q = `name='${name}' and trashed=false`
  if (parent) q += ` and '${parent}' in parents`
  const res = await driveFetch(
    `${API_ROOT}/files?q=${encodeURIComponent(q)}&fields=files(id,name,mimeType)&pageSize=1`,
    { headers: authHeaders(token) })
  const { files } = await res.json()
  return files?.[0] ?? null
}

/** Find-or-create a folder. Returns its id. */
export async function ensureFolder(token, name, parent = null) {
  const found = await findFile(token, name, parent)
  if (found) return found.id
  const res = await driveFetch(`${API_ROOT}/files`, {
    method: 'POST',
    headers: { ...authHeaders(token), 'Content-Type': 'application/json' },
    body: JSON.stringify({
      name, mimeType: FOLDER_MIME,
      ...(parent ? { parents: [parent] } : {}),
    }),
  })
  const { id } = await res.json()
  return id
}

/** List the (id, name, size) of a folder's children. */
export async function listChildren(token, folderId) {
  const q = `'${folderId}' in parents and trashed=false`
  const res = await driveFetch(
    `${API_ROOT}/files?q=${encodeURIComponent(q)}&fields=files(id,name,size)&pageSize=1000`,
    { headers: authHeaders(token) })
  const { files } = await res.json()
  return files ?? []
}

/** Create or update a file with binary content (multipart upload).
 *  Returns the file id. */
export async function uploadFile(token, name, mime, blob, { parentId, existingId } = {}) {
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
    headers: { ...authHeaders(token), 'Content-Type': `multipart/related; boundary=${boundary}` },
    body,
  })
  const { id } = await res.json()
  return id
}

/** Move a file to Drive's trash (Google empties it after 30 days). */
export async function trashFile(token, id) {
  await driveFetch(`${API_ROOT}/files/${id}`, {
    method: 'PATCH',
    headers: { ...authHeaders(token), 'Content-Type': 'application/json' },
    body: JSON.stringify({ trashed: true }),
  })
}

/** Download a file's content as a Blob. */
export async function downloadFile(token, id) {
  const res = await driveFetch(`${API_ROOT}/files/${id}?alt=media`,
    { headers: authHeaders(token) })
  return res.blob()
}

/** The signed-in user's email (via the userinfo endpoint). */
export async function getUserEmail(token) {
  const res = await fetch('https://www.googleapis.com/oauth2/v3/userinfo',
    { headers: authHeaders(token) })
  if (!res.ok) return null
  const { email } = await res.json()
  return email ?? null
}
