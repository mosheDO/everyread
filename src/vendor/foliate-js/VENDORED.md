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

3. `paginator.js` — reliable touch page turns (marked `EVERYREAD PATCH`):
   - `#onTouchEnd` always snapped to the page under the current scroll offset.
     After a tap that turned the page, that ran mid-animation and pulled the
     page straight back, so `animated` could not be used at all. Patch: no snap
     (and no finger scrolling) while a turn is in progress.
   - Travel is measured over the whole gesture: up to 12px settles back (a
     wobbly tap), 40px or more moves exactly one page. Upstream only looked at
     the last movement's velocity, so short or paused swipes were ignored.
   - A tap that didn't move the page leaves the anchor alone, so
     resizing the page always returns to the same text.
   - `snap()` dispatches `swipeturn` when a swipe moves to another page.
   - `snap()` holds the navigation lock until it settles; new `locked` getter
     lets the app queue taps instead of having them dropped.
   - `finishTurn()` completes a sliding turn at once, so the position is saved
     when the app is hidden mid-slide; `turnDone` also covers loading the next
     section.
   - `#afterScroll` no longer reports the blank spacer page at a section's edge
     as a position (its CFI resolves to the section start, so saving it lost
     the reader's place).
   - Slide duration 300ms → 200ms.

4. `paginator.js` — `setStyles()` and `expand()` do nothing once the view is
   closed (their delayed callbacks used to throw when a view closed quickly).

5. `inserted.js` (new) + `view.js`, `epub.js`, `paginator.js` (marked
   `EVERYREAD PATCH`) — the app inserts translations into the page as
   `<er-translation>` elements. Upstream's CFI code already takes a node filter
   but nothing passed one; now `fromRange`/`toRange` ignore those elements, so
   a position is the same CFI whether or not translations are showing.
   `getVisibleRange()` ignores them too, except on a page that holds nothing
   else (it used to fall back to the start of the chapter).

6. `tts.js` (marked `EVERYREAD PATCH`) — read aloud from the page in view:
   - `from(page)` is rewritten: it resumes the last sentence if that begins on
     the page, else takes the first sentence that does, else starts at the
     page's first word. Upstream threw when no block matched, and spoke the
     whole block, from an earlier page, when no segment began on the page.
   - `resume()` uses the block as it was loaded, since `from()` may have cut it.
   - Text before a mark is also removed when the mark comes first in its element.
   - All nodes of a block are spoken, not only the first.
   - A missing or invalid language ("en_US") no longer makes `Intl.Segmenter` throw.

7. `view.js`, `paginator.js`, `overlayer.js` (marked `EVERYREAD PATCH`) — the
   sentence being spoken is drawn as a mark. Upstream selects it, which opens
   the app's selection bar, blocks taps and replaces the reader's selection:
   - `initTTS()` takes an optional `highlight` callback.
   - `showAnchor()` scrolls to a range without touching the selection.
   - `hitTest()` skips marks drawn with `passive`, so a saved highlight under
     the spoken sentence can still be tapped.

## Scripts in books

Not a patch, but the vendored code depends on it: `paginator.js` and
`fixed-layout.js` show a book's pages in same-origin frames with `allow-scripts`
(WebKit needs it for events), so the sandbox alone would let a book's code reach
the whole library. The Content Security Policy in `index.html` is what blocks
it, because `blob:` pages inherit it. Any other page that opens books needs the
same policy.
