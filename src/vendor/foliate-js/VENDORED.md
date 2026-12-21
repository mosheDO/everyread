# Vendored: foliate-js 1.0.1 (MIT)

Copied from npm `foliate-js@1.0.1` (https://github.com/johnfactotum/foliate-js).
The upstream README states the API is unstable and recommends vendoring/submodule.

## Local patches

1. `paginator.js` — internal `View.render()` race guard:
   upstream checks only `this.document` (the iframe's `contentDocument` exists
   *while its section is still parsing*, when `document.body` is still null).
   A container resize in that window ran `columnize()` →
   `TypeError: Cannot destructure property 'style'` and killed the render
   pipeline (blank reader, no contents, no relocation events) — reproducible
   on mobile viewports. Patch: `if (!layout || !this.document?.body) return`.

2. `paginator.js` — `getVisibleRange()` + `#afterScroll()` guards:
   during a section load the visible-range computation ran against a
   half-parsed doc → `createTreeWalker: parameter 1 is not of type 'Node'`,
   aborting the load continuation (pixels painted natively, but contents
   never registered: no 'load' events, empty `getContents()`, dead taps).
   Patches: `if (!doc?.body) return null` / `if (!range) return`.
