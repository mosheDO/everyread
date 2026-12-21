# Everyread

**Offline-first web reader for every device** — one codebase, installable as a PWA,
no accounts required, books never leave your device. Mobile-first UI, tap-page
turning, table of contents, in-reader settings, seek bar, immersive mode.

## Formats

| Format | Engine | License |
|---|---|---|
| EPUB 2/3, MOBI, AZW3/KF8, FB2, CBZ | foliate-js **1.0.1, vendored** (`src/vendor/foliate-js/`, see `VENDORED.md` for local patches) | MIT |
| PDF | [pdf.js](https://github.com/mozilla/pdf.js) — A/B-canvas crossfade, pinch zoom | Apache-2.0 |
| TXT, Markdown | built-in | — |

Planned: DjVu (djvu.js, GPL), DOCX (mammoth, BSD), unrar'd CBR.

## Reader features

- **Tap zones**: tap left/right edge to turn pages, tap center for immersive
  mode (bars slide away). Swipes and text selection stay with the engine.
  Works inside the EPUB's cross-document content via screen-space hit zones.
- **Contents sheet**: table of contents (EPUB nav / PDF outline), current-chapter
  highlight, jump on tap.
- **Settings in-reader**: text size (live reflow), theme (light/sepia/dark —
  applies to the whole shell + book, not just the page).
- **Seek bar**: drag to any position; chapter/page label in the top bar.
- **Keyboard**: ←/→/PageUp/PageDown/Space to turn, Esc to close (or dismiss the sheet).
- **Progress**: saved per book (CFI-accurate for EPUB, page for PDF) and restored
  on reopen; cards show reading progress bars.
- **PDF**: smooth crossfaded page turns with adjacent-page prefetch, pinch zoom,
  fit-width re-layout on resize/rotation.

## Run it

```bash
npm install
npm run dev      # http://localhost:5173
npm run build     # production bundle in dist/
npm run preview   # serve the production build
```

Then **install it as an app**: browser menu → "Install / Add to Home Screen".
It works fully offline (books + engines are cached by the service worker).

## Testing

End-to-end browser suite — **30 checks, two device profiles**:

- *desktop* (1280×900): import EPUB → metadata → render → keyboard paging →
  close/reopen with position restore → PDF import & page navigation
- *mobile* (iPhone 13 emulation, 390×844 touch): no horizontal overflow,
  tap-edge page turns, reader menu sheet, TOC navigation, font-size setting,
  seek slider, immersive toggle

```bash
python3 tests/make_fixtures.py   # builds tests/fixtures/*.epub|.pdf (once)
npm run build && npm run preview -- --port 4173 &
python3 tests/e2e_read.py        # expects the preview server on :4173
```

Requires `playwright` + its chromium (`python3 -m playwright install chromium`).

## Architecture

```
index.html
└── src/
    ├── main.js                  app shell: routing, theming, sheet/TOC, slider,
    │                            immersive mode, progress, keyboard nav
    ├── db.js                    IndexedDB (books/files/state) — on-device only
    ├── library.js               library grid, import (click + drag&drop), delete
    ├── entitlement.js           license JWT verification (Web Crypto)  [Phase 3]
    ├── engines/
    │   ├── foliate-engine.js    EPUB/MOBI/FB2/CBZ via <foliate-view>
    │   ├── pdf-engine.js        PDF via pdf.js (A/B canvas, pinch zoom)
    │   └── text-engine.js       TXT/Markdown scrollable reader
    ├── vendor/foliate-js/       vendored engine (patches documented in VENDORED.md)
    └── styles.css
docs/
└── entitlement-api.md           accounts + Stripe + JWT licensing spec
```

**Storage model:** books are stored as Blobs in IndexedDB with
`navigator.storage.persist()` requested to prevent eviction. Upgrade path:
OPFS (origin private file system) for large libraries.

**Privacy model:** nothing is uploaded. Ever. (Optional Phase-3 sync will use
the user's own Google Drive/Dropbox — same approach ReadEra Premium takes,
zero server storage cost.)

## Roadmap

- [x] Phase 1 — MVP: EPUB/PDF/CBZ/TXT, library, themes, offline PWA, progress
- [x] Phase 2 — mobile & reader UX: responsive shell (safe areas), tap zones,
      TOC sheet, in-reader settings (font size/theme), seek bar, immersive
      mode, smooth PDF turns; foliate-js vendored + patched (see VENDORED.md)
- [ ] Phase 2b — highlights & notes (foliate overlayer), full-text search, TTS
- [ ] Phase 3 — business: OAuth accounts, Stripe subscriptions, JWT entitlement
      (spec ready: `docs/entitlement-api.md`), DOCX/DjVu, Tauri desktop shell

## License

MIT — see [LICENSE](LICENSE). Engine licenses: foliate-js (MIT), pdf.js (Apache-2.0).
DjVu/CBR additions later will be GPL/AGPL — decide before shipping a closed product.
