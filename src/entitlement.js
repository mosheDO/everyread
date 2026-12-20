// Entitlement: client-side verification of server-issued license JWTs.
//
// Design (spec: docs/entitlement-api.md), hardened by lessons learned from
// reverse-engineering ReadEra's licensing:
//   - ES256 signatures verified with Web Crypto against bundled public keys
//   - `sub` binds the license to the ACCOUNT (multi-device by design)
//   - `exp` checked against SERVER time (anti clock-rollback)
//   - licenses work offline until they expire; revocation on next refresh
//
// TODO(backend): replace KEYS with your production key(s).
// Generate a pair:  openssl ecparam -name prime256v1 -genkey -noout -out ec.pem
//                   openssl ec -in ec.pem -pubout -out ec-pub.pem
// Then base64 the raw SPKI body of ec-pub.pem into KEYS below.

// kid -> base64 (standard) SPKI body, i.e. contents of ec-pub.pem without
// the BEGIN/END lines and newlines.
export const KEYS = {
  // 'k1': 'MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAE...',
}

export const EXPECTED_ISSUER = 'https://api.everyread.app'
export const PREMIUM_PRODUCTS = ['premium_1week', 'premium_1month', 'premium_1year']

const te = new TextEncoder()
const td = new TextDecoder()

const b64ToBytes = s => Uint8Array.from(atob(s), c => c.charCodeAt(0))
const b64uToBytes = s => b64ToBytes(s.replace(/-/g, '+').replace(/_/g, '/').padEnd(Math.ceil(s.length / 4) * 4, '='))

async function importKey(spkiB64) {
  return crypto.subtle.importKey(
    'spki', b64ToBytes(spkiB64),
    { name: 'ECDSA', namedCurve: 'P-256' }, false, ['verify'])
}

// ES256 signatures on the wire are raw r||s (64 bytes); Web Crypto wants DER.
function rawSigToDer(raw) {
  const r = raw.slice(0, 32), s = raw.slice(32)
  const trim = b => { let i = 0; while (i < b.length && b[i] === 0) i++; let out = b.slice(i)
    if (out.length && out[0] & 0x80) out = new Uint8Array([0, ...out]); return out }
  const rr = trim(r), ss = trim(s)
  const der = new Uint8Array(6 + rr.length + ss.length)
  der.set([0x30, der.length - 2, 0x02, rr.length], 0); der.set(rr, 4)
  der.set([0x02, ss.length], 4 + rr.length); der.set(ss, 6 + rr.length)
  return der
}

/**
 * Verify one license JWT.
 * @param {object} opts
 *   userId      — signed-in user's id (licenses are account-bound)
 *   trustedTime — ms; use the `time` field of the last /purchases response
 *   keys        — kid -> SPKI base64 (defaults to bundled KEYS)
 * @returns the decoded payload (throws on any failure)
 */
export async function verifyLicense(jwt, { userId, trustedTime = Date.now(), keys = KEYS } = {}) {
  const parts = jwt.split('.')
  if (parts.length !== 3) throw new Error('license: malformed token')

  const header = JSON.parse(td.decode(b64uToBytes(parts[0])))
  const payload = JSON.parse(td.decode(b64uToBytes(parts[1])))
  const sig = b64uToBytes(parts[2])

  if (header.alg !== 'ES256') throw new Error(`license: unsupported alg ${header.alg}`)
  const spki = keys[header.kid]
  if (!spki) throw new Error(`license: unknown key id ${header.kid}`)

  const ok = await crypto.subtle.verify(
    { name: 'ECDSA', hash: 'SHA-256' },
    await importKey(spki),
    rawSigToDer(sig),
    te.encode(`${parts[0]}.${parts[1]}`))
  if (!ok) throw new Error('license: bad signature')

  if (payload.iss !== EXPECTED_ISSUER) throw new Error('license: wrong issuer')
  if (String(payload.sub) !== String(userId)) throw new Error('license: wrong account')
  const nowSec = (trustedTime ?? Date.now()) / 1000
  if (typeof payload.exp !== 'number' || payload.exp < nowSec) throw new Error('license: expired')
  if (!PREMIUM_PRODUCTS.includes(payload.prd)) throw new Error(`license: unknown product ${payload.prd}`)

  return payload
}

/**
 * Fetch entitlements from the backend.
 * Returns { serverTime, licenses } — verify with verifyLicense().
 */
export async function fetchPurchases({ apiBase = EXPECTED_ISSUER, accessToken }) {
  const res = await fetch(`${apiBase}/api/v1/purchases`, {
    headers: { Authorization: `Bearer ${accessToken}` },
  })
  if (res.status === 401) throw new Error('entitlement: session expired — re-auth needed')
  if (!res.ok) throw new Error(`entitlement: server error ${res.status}`)
  const { time, items } = await res.json()
  return { serverTime: new Date(time).getTime(), licenses: items ?? [] }
}

/** True if any verified license grants premium. Throws only on malformed input. */
export async function hasPremium(licenses, { userId, serverTime, keys }) {
  for (const jwt of licenses) {
    try {
      await verifyLicense(jwt, { userId, trustedTime: serverTime, keys })
      return true
    } catch (e) {
      if (String(e.message).includes('malformed')) throw e
      // expired / revoked / wrong account — skip, keep checking the rest
    }
  }
  return false
}
