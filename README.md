# Everyread

**Offline-first web reader for every device** — one codebase, installable as a PWA,
no accounts required, books never leave your device.

## Formats

| Format | Engine | License |
|---|---|---|
| EPUB 2/3, MOBI, AZW3/KF8, FB2, CBZ | [foliate-js](https://github.com/johnfactotum/foliate-js) | MIT |
| PDF | [pdf.js](https://github.com/mozilla/pdf.js) | Apache-2.0 |
| TXT, Markdown | built-in | — |

Planned: DjVu (djvu.js, GPL), DOCX (mammoth, BSD), unrar'd CBR.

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

End-to-end browser test (imports a generated EPUB + PDF, verifies rendering,
page turns, progress save/restore, and the view-switching regression):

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
    ├── main.js                  app shell: routing, theming, progress, keyboard nav
    ├── db.js                    IndexedDB (books/files/state) — on-device only
    ├── library.js               library grid, import (click + drag&drop), delete
    ├── entitlement.js           license JWT verification (Web Crypto)  [Phase 3]
    ├── engines/
    │   ├── foliate-engine.js    EPUB/MOBI/FB2/CBZ via <foliate-view>
    │   ├── pdf-engine.js        PDF via pdf.js canvas rendering
    │   └── text-engine.js       TXT/Markdown scrollable reader
    └── styles.css
docs/
└── entitlement-api.md           accounts + Stripe + JWT licensing spec
```

**Storage model:** books are stored as Blobs in IndexedDB with
`navigator.storage.persist()` requested to prevent eviction. Upgrade path:
OPFS (origin private file system) for large libraries.

**Privacy model:** nothing is uploaded. Ever. (Optional Phase-2 sync will use
the user's own Google Drive/Dropbox — same approach ReadEra Premium takes,
zero server storage cost.)

## Roadmap

- [x] Phase 1 — MVP: EPUB/PDF/CBZ/TXT, library, themes, offline PWA, progress
- [ ] Phase 2 — parity: MOBI/FB2 engines wired to library metadata, full-text search,
      quotes/notes, TTS (Web Speech API), Drive/Dropbox sync of reading state
- [ ] Phase 3 — business: OAuth accounts, Stripe subscriptions, JWT entitlement
      (spec ready: `docs/entitlement-api.md`), DOCX/DjVu, Tauri desktop shell

## License

MIT — see [LICENSE](LICENSE). Engine licenses: foliate-js (MIT), pdf.js (Apache-2.0).
DjVu/CBR additions later will be GPL/AGPL — decide before shipping a closed product.
