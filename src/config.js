// Google OAuth client ID. Public by design (it's a front-end OAuth client —
// no secret). Read at runtime so tests can inject a stub ID via localStorage.
// Set VITE_GOOGLE_CLIENT_ID (or localStorage) to enable real sign-in.

export const getClientId = () =>
  localStorage.getItem('everyread-google-client-id')
  || import.meta.env.VITE_GOOGLE_CLIENT_ID
  || null

export const isGoogleConfigured = () => !!getClientId()

// GoatCounter site code (the name before .goatcounter.com), see visit-count.js.
// Public by design. Unset = no visits are counted. An empty value in
// localStorage turns it off in a build that has a code (for the tests).
export const getCounterCode = () =>
  (localStorage.getItem('everyread-goatcounter')
    ?? import.meta.env.VITE_GOATCOUNTER_CODE)
  || null
