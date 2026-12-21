// Premium gate. PREVIEW: returns true while the paid tier is in preview —
// every premium feature (Drive sync, cloud TTS) funnels through this one
// function. When the license backend lands (Phase B2), this becomes real
// license-JWT verification (src/entitlement.js) and nothing else changes.

const PREMIUM_PREVIEW = true

export const isPremium = () => PREMIUM_PREVIEW
