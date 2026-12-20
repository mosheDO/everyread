# Everyread — Entitlement API Specification

> Status: **draft v1** — design informed by reverse-engineering ReadEra's production
> licensing (see analysis notes) and by standard industry patterns (JWT offline
> entitlements, Stripe webhooks, JWKS key rotation).

## 1. Goals & threat model

| Goal | Decision |
|---|---|
| Offline access for paying users | Short-lived **signed license JWTs**, verified client-side against an **embedded public key** |
| No forgeable client-side payment artifacts | All payments happen **server-side via Stripe Checkout**; the client never sees payment state, only signed licenses |
| Multi-device per account | License is bound to **`sub` = userId**, not to a device |
| Anti clock-rollback | `exp` is checked against **server-provided trusted time**, cached locally |
| Revocation | Tokens are short-lived; revocation = stop issuing. Bounded by `exp` |
| Resilience to key compromise | `kid` + key rotation; old keys stay bundled for grace period |
| Honest expectations | **Any client-side feature gate can be patched out** by a determined attacker with the source/bundle. Mitigate, don't pretend: keep the highest-value features **server-mediated** (see §8) |

We deliberately do **not** rely on: client-side billing receipts, obfuscation,
device attestation (web has no equivalent of Play Integrity), or "secret"
endpoints. Obfuscation only buys time; correctness of the crypto buys security.

## 2. Architecture

```
┌────────────┐  OAuth (Google/Apple)  ┌─────────────────┐
│  Browser   │ ─────────────────────► │  Auth API        │
│  (PWA)     │ ◄────────────────────── │  /auth/*         │
│            │   session tokens        └─────────────────┘
│ verifyLicense()                      │
│   via embedded pubkeys               ▼
│            │  GET /api/v1/purchases ┌─────────────────┐
│            │ ◄────── {time, items:[jwt]} ── License    │
└────────────┘                        │  Issuer (same    │
        ▲                             │  service)        │
        │ Stripe Checkout             └────────▲────────┘
        └───────────────────────── ┌──────────┴─────────┐
                                  │ Stripe Webhooks      │
                                  │ /webhooks/stripe    │
                                  └─────────────────────┘
```

One small service (Node/Deno/Go — anything) hosts Auth + Purchases + Webhooks.
State: one `users` table + one `entitlements` table. Object storage: none
(licenses are tiny; books never touch our servers).

## 3. Auth

MVP: **OAuth 2.0 code flow with Google** (no password infra). Later: Apple.

| Endpoint | Notes |
|---|---|
| `POST /auth/token` | Exchange OAuth `code` (+ PKCE) → `{ access_token, refresh_token, user }`. Access tokens: short-lived (1 h), JWT or opaque; HttpOnly-cookie **and/or** Bearer |
| `POST /auth/refresh` | Rotate refresh token on use (revoke old), issue new access token |
| `POST /auth/logout` | Revoke refresh token |

`user.id` is the **license subject** — stable across devices. Never reuse email
as subject (emails change; ids shouldn't).

## 4. Purchases & entitlement

| Endpoint | Auth | Description |
|---|---|---|
| `POST /api/v1/checkout` | access | `{ plan }` → `{ url }` — creates a Stripe Checkout Session (subscription mode) with `client_reference_id = userId` |
| `GET /api/v1/purchases` | access | **The core.** → `200 { "time": "<RFC3339 server time>", "items": ["<license JWT>", ...] }` — all currently-valid licenses for the signed-in user |
| `POST /webhooks/stripe` | Stripe sig | Source of truth for payment events → upsert/expire `entitlements` rows |

### Purchase lifecycle

```
user clicks "Subscribe" → POST /checkout → redirect to Stripe
Stripe confirms payment  → webhook (customer.subscription.created|updated)
                       → entitlements row: {userId, prd, current_period_end}
client polls (or pushes)  → GET /purchases
                       → server signs license JWT from entitlement row
```

## 5. License JWT specification

```jsonc
// header
{ "alg": "ES256", "kid": "k1" }

// payload
{
  "iss": "https://api.everyread.app",
  "sub": "183274",                          // userId — ACCOUNT-bound, not device
  "prd": "premium_1month",                  // product id
  "iat": 1770000000,
  "exp": 1772592000                         // ≤ 30 days from iat
}
```

| Claim | Why |
|---|---|
| `iss` fixed, verified | blocks tokens minted by anything but the issuer key |
| `sub` = userId | account-bound; multi-device by design; sharing an account shares premium (accepted business trade-off) |
| `prd` enumerated client-side | the client only honors a known product list |
| `exp` ≤ 30 days | offline grace window is bounded; revocation latency ≤ 30 d; refresh re-issues |
| `kid` | seamless key rotation; multiple keys bundled in client |

**Algorithm: ES256** (ECDSA P-256/SHA-256) — small keys/signatures, native
Web Crypto support, no 3rd-party lib in the client. Reject every other `alg`.

## 6. Client verification flow (`src/entitlement.js`)

1. On app start (and hourly while online): `fetchPurchases({ accessToken })`
2. Store `{ serverTime, licenses }` locally
3. Verify each JWT: signature (ES256, embedded SPKI, `kid`-selected) → `iss` → `sub` === current userId → `exp` vs **server time** → `prd` ∈ allowed products
4. Premium state = any license passes. Cache with TTL 1 h; re-check on TTL expiry
5. **Clock-rollback defense**: persist `serverTime` and never accept "now" earlier than `lastServerTime − 10 min` for expiry checks (a device set to the past can't resurrect an expired license it no longer holds… and one it *does* hold only lives until its natural `exp`)

## 7. Key rotation

- Keys live in a KMS/HSM or at minimum a locked-down signing service; **the web client only ever holds public keys**
- Add new key: sign new licenses with `kid: k2`, both keys bundled client-side
- Remove old key: after all unexpired `k1` licenses have lapsed (≥ 30 d + release lag)
- Optional: publish `/.well-known/jwks.json` for tooling; the client still prefers bundled keys (offline-first, no TOFU)

## 8. What to gate, and where

| Feature | Gate | Rationale |
|---|---|---|
| Themes, TTS, custom fonts | client-side premium flag | convenience gate; patchable, accept it |
| **Sync relay** (future server feature) | **server-side** | cannot be patched out — the value lives on the server |
| Anything involving our compute | server-side | same |

Rule: **client gates sell honesty; server gates protect revenue.** Ship at least
one genuinely server-side feature in the paid tier from day one.

## 9. Server security checklist

- [ ] Stripe webhook: verify `stripe-signature`, idempotent handlers, replay window ≤ 5 min
- [ ] Rate-limit `/auth/*` and `/purchases` (per-user + per-IP)
- [ ] `exp` never > 30 d; `iat`/`exp` sanity-checked at issue
- [ ] Access tokens 1 h; refresh rotation + reuse detection (revoke family on reuse)
- [ ] Signing key offline-backup'd, never in the web repo; only public key in repo
- [ ] `/purchases` returns **server time** always (trusted time anchor)
- [ ] Log issuance events (`jti` optional) for audit; no PII in JWTs
- [ ] CORS limited to app origins; HSTS; secure cookies if cookie sessions

## 10. Error contract

`GET /api/v1/purchases`:
- `200` — `{ time, items }` (possibly empty `items` = free user)
- `401` — session expired → client refreshes or re-auths
- `429` — rate limited → client backs off
- `5xx` — client keeps using last **verified** cached state until TTL
