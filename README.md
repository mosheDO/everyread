# Everyread

[![CI](https://github.com/mosheDO/everyread/actions/workflows/ci.yml/badge.svg)](https://github.com/mosheDO/everyread/actions/workflows/ci.yml)

**Offline-first web reader for every device** — one codebase, installable as a PWA,
no accounts required, books never leave your device. Mobile-first UI, tap-page
turning, table of contents, in-reader settings, seek bar, immersive mode.

**Live app:** <https://moshedo.github.io/everyread/> — open it, then
*Install app / Add to Home Screen*; everything (books, engines, UI) is cached
and works fully offline.

## Formats

| Format | Engine | License |
|---|---|---|
| EPUB 2/3, MOBI, AZW3/KF8, FB2, CBZ | foliate-js **1.0.1, vendored** (`src/vendor/foliate-js/`, see `VENDORED.md` for local patches) | MIT |
| PDF | [pdf.js](https://github.com/mozilla/pdf.js) — crossfaded page turns, pinch zoom | Apache-2.0 |
| TXT, Markdown | built-in | — |

Planned: DjVu (djvu.js, GPL), DOCX (mammoth, BSD), unrar'd CBR.

## Reader features

- **Tap zones**: tap left/right edge to turn pages, tap center for immersive
  mode. The page always fills the whole screen (line length stays readable on
  wide displays) and the bars slide over it, so the text never moves. Books open
  with the bars hidden, and turning a page hides them. Works with imprecise fingers: slow presses, wobbly
  taps and quick repeated taps each turn exactly one page. EPUB-type books also
  turn by swiping, and pages slide (unless the device asks for reduced motion).
- **Page-turning guide**: shown over the first book opened on a touch device;
  reopen it from the Aa tab.
- **Right-to-left books**: Hebrew/Arabic books advance to the left — taps,
  swipes and ←/→ follow the book, even when the file declares no direction.
- **Contents sheet**: table of contents (EPUB nav / PDF outline), current-chapter
  highlight, jump on tap.
- **Settings & help** (⚙ in the library): the settings that apply to every book
  — text size, font, line spacing, page numbers, open last book, translation
  language, app language, theme — without opening one, plus Drive sync and short
  help topics. They are the Aa tab's own controls, moved into the window while
  it is open; rows about the open book are marked `book-only`.
- **Settings in-reader**: text size, font and line spacing (live reflow,
  remembered for all books), theme (light/sepia/dark —
  applies to the whole shell + book, not just the page).
- **Fonts**: the book's own, or Frank Ruhl Libre, David Libre, Heebo, Literata,
  Atkinson Hyperlegible and OpenDyslexic — bundled, so they work offline. The
  last three have no Hebrew letters and borrow them from Frank Ruhl Libre or Heebo.
- **Seek bar**: drag to any position; page and percentage beside it.
- **Keyboard**: ←/→/PageUp/PageDown/Space to turn, Esc to close (or dismiss the
  guide or sheet).
- **Mouse wheel**: scroll down/up to turn pages (one turn per gesture; reversed
  gestures are honored instantly). PDF zoomed in? The wheel pans instead.
- **Full-text search** (EPUB/MOBI/FB2): search the whole book from the reader
  menu, results grouped by chapter with excerpts; matches are outlined on the
  page and selected when you jump to them.
- **Page numbers**: a page is one screenful, so every turn adds exactly 1. Three
  modes (Aa tab, remembered per user): **Book** *(default)* — one continuous
  count across the whole book; **Chapter** — pages of the current chapter;
  **Off** — percentage only. Book numbers are never estimated: chapters are laid
  out and counted in the background (percentage shown meanwhile), and the count
  is remembered per book and layout. Only a new font, size, spacing or screen
  size changes them. One number shows at a time: under the page while the bars
  are hidden, beside the slider (`p. 34 / 342 · 10%`) while they show.
- **Reader menu**: drops from the top bar under the ☰ button on desktop;
  bottom sheet on phones. Tabs: Contents · Search · Quotes · Marks · Aa.
- **Footnote popups** (EPUB/MOBI/FB2): tapping a footnote reference shows the
  note in a popup next to it instead of navigating away — themed like the page,
  scrollable, click outside to close.
- **Dictionary**: select a single word → **Look up** shows definitions,
  phonetics and examples (free English dictionary; needs a connection).
- **Reading help** (EPUB/MOBI/FB2; the 文A button or the Aa tab): translations
  inside the page, for reading a whole book in a language you are still
  learning. **Tap** shows a sentence's translation right under it (tap again to
  hide); the text starts a little lower, and tapping the empty strip above it
  shows the bars. **Show all** puts one under every paragraph, and shows
  percentages instead of page numbers. Uses the browser's built-in [Translator API](https://developer.chrome.com/docs/ai/translator-api)
  where there is one (Chrome on desktop, and on some Android phones): on-device,
  no limit, nothing sent. Elsewhere only Tap works, and each tapped sentence goes
  to MyMemory (5,000 free characters a day). Translations are kept on the device,
  so rereading is instant and offline; they are not part of a Drive backup.
- **Translate**: select any text — word, phrase, or sentence, any language —
  → **Translate** shows the translation with its language pair. Target
  language configurable (in the popup or the Aa tab; defaults to your browser
  language), 300-character selections. Same translators as Reading help; when the online one is used, a
  note in the popup says that only the selected text was sent.
- **Quotes & highlights** (EPUB/MOBI/FB2): select text → **Highlight** or
  **Quote** (with a note). Stored in IndexedDB, re-drawn on every reopen,
  listed in the menu with jump/remove — and **Export Markdown** downloads
  everything as a dated .md file.
- **Reading stats**: per-book reading time (visible in the Aa tab) —
  accumulates while you read, skips hidden-tab time, saved with your progress.
- **Bookmarks** (all formats): ☆ in the toolbar bookmarks the current page
  (CFI for EPUB, page number for PDF, position for TXT); jump back from the
  Marks tab.
- **Read aloud** (EPUB/MOBI/FB2): ▶︎ in the toolbar reads the book via the Web
  Speech API, from the first sentence that begins on the current page and in
  the book's language (Hebrew is recognised by its letters, as many books are
  labelled wrongly; without a matching voice a window lists the steps that add
  one on that device). Highlights each sentence, follows page/section turns;
  after a pause it repeats the interrupted sentence. Choose the **reading voice**
  in the Aa tab (online voices are marked: the text is sent to their provider),
  and select a word → **Say as…** to correct how it is said in that book, such as
  a Hebrew name the voice gets wrong. While it reads, a bar above the seek bar
  has the **speed** (0.75× to 2×, remembered) and a **sleep timer** (15, 30 or 60
  minutes, or the end of the chapter): it finishes the sentence, stops, and lets
  the screen turn off. Several chapters inside one file of the book count as one.
  Some browsers may stop speaking when the screen locks or the app is in the background.
- **Relaunch where you left off**: reading positions are saved by exact text
  anchor (CFI), flushed the instant the app is hidden (no lost last page turn),
  and restored to the same spot on any device. On Android, the **back button**
  behaves like a native app: closes the menu or popup, then the book — only
  back *at* the library exits (`src/back.js` explains why this takes both
  `CloseWatcher` and a history entry).
- **Screen stays on while reading** (where the browser supports the Screen Wake
  Lock API); after 10 minutes without a touch the device's own timeout applies.
- **Hebrew & English interface**: follows the browser language, with a manual
  switch in the library bar and the Aa tab (remembered). Hebrew flips the whole
  shell to right-to-left; each book keeps its own direction. To add a language,
  copy `src/i18n/en.js`, translate it, and register it in `src/i18n.js`.
- **Library**: sort (recent/title/author/progress), live search box, and a
  "continue reading" banner for the most recent unfinished book. Books read to
  the end move to a foldable **Finished** section; the ✓ on a card marks or
  unmarks one by hand. The mark syncs with Drive.
- **Select several books**: *Select* beside the sort menu turns the cards into
  checkboxes, to mark books as finished, share or download them (as one ZIP
  file), or remove them together. *Select all*
  takes the books shown, so a search narrows it.
- **Share or download a book**: ⤓ on a card, or *Book file* in the Aa tab, gives
  the original file back under a readable name. Share appears only where the
  browser can share that kind of file; Download works for all of them.
- **Share the app**: *Share Everyread* in Settings & help opens the device's share
  sheet with the app's link, or copies the link where there is none.
- **Receiving books from the OS**: on Android, share a book file to Everyread
  (Files → long-press → **Share → Everyread**) and it imports automatically —
  the service worker catches the share without any server. On desktop Chrome
  /ChromeOS, the app registers as a **file handler**: double-clicking an
  EPUB/PDF/etc. opens Everyread with the book. (Android's "Open with" chooser
  is reserved for native apps — the share sheet is the supported web-app path.)
  On phones the empty library says which way works there, and *Opening books
  from other apps* in Settings & help covers every device.
- **Drive sync** *(premium preview)*: sign in with Google and back your whole
  library up to **your own Google Drive** — a visible "Everyread" folder with
  the book files plus a snapshot of positions, highlights, bookmarks and
  reading stats. Sign in on any other device and **Restore from Drive**
  rebuilds the library (content-hash dedupe means nothing ever duplicates).
  While signed in, positions, highlights and bookmarks **sync by themselves**:
  sent when you close a book or leave the app (new books too), fetched when you
  open a book, come back to the app or get back online. The **furthest page**
  wins; paging back afterwards is left alone, and *Restore* returns to it. Google's sign-in lasts about an hour and is not kept between
  launches; after that a “Tap to sync” button renews it. Books from another
  device arrive with *Restore*.
  Removing a book while signed in asks whether to remove it from this device
  only (it stays in the backup) or from Drive too (its file goes to Drive's
  trash). A device that still has the book uploads it again only when you tap
  *Back up now* there.
  Client-only: the app talks straight to Drive (`drive.file` scope — it can
  only touch files it created); nothing is stored on any server of ours.
  Needs a Google OAuth client ID — see *Deploy & sync setup* below.
- **No duplicate imports**: files are fingerprinted (SHA-256 of the content) at
  import — re-drops and renamed copies of books you already have are skipped
  with a small notice; different editions import normally. Libraries from
  before this feature are backfilled in the background.
- **PDF**: smooth crossfaded page turns with adjacent-page prefetch, pinch zoom,
  fit-page re-layout on resize/rotation. The library shows the first page as the
  cover, and the PDF's own title and author when it has usable ones; PDFs added
  before this get their cover in the background.

## Run it

```bash
npm install
npm run dev      # http://localhost:5173
npm run build     # production bundle in dist/
npm run preview   # serve the production build
```

Then **install it as an app**: browser menu → "Install / Add to Home Screen".
It works fully offline (books + engines are cached by the service worker).

## Deployment & CI

Every pull request and push to `main` runs the full e2e suite in GitHub Actions,
spread over four machines. The app is built once, with the live site's settings,
and all four test that build; on `main` the same files are then published to
GitHub Pages (`.github/workflows/ci.yml`). Runs on `main` wait for each other, so
an older version can't replace a newer one. If several are waiting, GitHub keeps
only the newest, which includes the others' changes.

The app is built with `base: '/everyread/'` so all assets, the manifest and
the service worker resolve under the Pages path prefix.

## Deploy & sync setup

The app deploys itself via CI (see above). To enable **Drive sync** for real
users (the e2e suite stubs Google, so CI works without this):

1. [Google Cloud Console](https://console.cloud.google.com) → create a project
2. Enable the **Google Drive API** for it
3. Configure the **OAuth consent screen** (External; add yourself as a test
   user) with the scopes `drive.file`, `userinfo.email` and `userinfo.profile`
4. Create an **OAuth Client ID** (Web application) with authorized JavaScript
   origins, without a path: `http://localhost:5173` and
   `https://moshedo.github.io`
5. **Live site**: add the client ID as a repository *variable* named
   `VITE_GOOGLE_CLIENT_ID` (Settings → Secrets and variables → Actions →
   Variables), then re-run **all** jobs of the last run on `main`: the value is
   built into the app. **Locally**: put
   `VITE_GOOGLE_CLIENT_ID=...` in `.env`. The ID is public by design; the
   client secret is not used.
6. When it works, **publish** the consent screen (Audience → Publish app).
   Until then only the listed test users can sign in. Everyone uses their own
   Google account and their own Drive.

## Visitor counter

The live app counts how many devices open it, with
[GoatCounter](https://www.goatcounter.com) (`src/visit-count.js`): one request
per device per day, no cookies and no script of theirs. Paths: `/everyread/` is
the browser, `/everyread/installed` the installed app. Readers can turn it off in
Settings & help. To enable it, create a GoatCounter account and add its site code
(the name before `.goatcounter.com`) as a repository *variable* named
`VITE_GOATCOUNTER_CODE`, then re-run all jobs, as above. Without it nothing is
counted and the switch is hidden. The tests can't reach the real counter.

## Testing

The suite uses a fake Google. To check sync against the **real** Drive, run
`npm run dev` with `VITE_GOOGLE_CLIENT_ID` set, open
`http://localhost:5173/everyread/tests/drive_live.html` and sign in: it tries
every operation in a temporary “Everyread test” folder.

End-to-end browser suite — **682 checks, thirty-two journeys**:

- *desktop* (1280×900): import EPUB → metadata → render → footnote popup →
  page numbers (seek bar + printed footer) → keyboard + mouse-wheel paging →
  in-book search (results + match jump) → bookmarks (save, list, jump) →
  dictionary lookup (stubbed API) → highlight save + Markdown export +
  persistence across reopen → reading-time stats → read-aloud state →
  close/reopen with position restore → PDF import, navigation, bookmarks &
  text search → library sort, search box, continue-reading banner
- *mobile* (iPhone 13 emulation, 390×844 touch): no horizontal overflow,
  tap-edge page turns, reader menu sheet, TOC navigation, font-size setting,
  seek slider, immersive toggle
- *upgrade*: a pre-v0.3 (schema v1) database upgrades to v5 on load, legacy
  books are hash-backfilled, add-books works immediately after, and books
  persist across a reload — pins the stale-service-worker regression class
- *duplicates*: re-importing the same file (and identical bytes under a
  different filename) is skipped with a notice; different files import
- *sync*: a stubbed Google sign-in + fake in-memory Drive prove the full
  round-trip — back up the library, wipe the device, restore it with
  reading positions intact; removing a book from the device only or from
  Drive too, and what happens when Drive fails; a large book goes on after a lost
  connection, and a folder that Drive lists in several pages is read whole
- *devices*: two devices share one Drive — the furthest reading position wins
  whichever device backs up last, highlights and bookmarks of both are kept,
  and a deleted highlight stays deleted
- *autosync*: reading on one device moves the other without backup or restore,
  also in an open book; the one-tap button after a relaunch; removed books
  don't come back by themselves
- *furthest*: a device that is behind moves to the furthest page even if it was
  read last, paging back isn't undone, two screen sizes don't nudge each other
- *signin*: no Drive permission, Google's script failing to load, and a sign-in
  that expires in the middle of a backup
- *intake*: an Android-style share POST is caught by the service worker,
  the book imports, and cache/URL are cleaned; a desktop file-handler
  launch (via a patched native launchQueue) imports its book too
- *resume* (mobile emulation): exact-anchor relaunch restore (a
  size-weighted fraction restore used to land pages away — caught and
  fixed), pagehide flushes a just-turned page instantly, viewport
  (URL-bar) changes keep the reading position; hardware back closes the
  sheet, then the book, then exits at the library
- *language*: switch to Hebrew and back (library and reader), RTL shell with
  unchanged page turns, persistence across reload, browser-language default,
  and a phone-width layout check in both languages
- *storage*: imports land in OPFS and survive a reload, legacy blob libraries
  migrate at launch and still open (including FB2, which needs its file name),
  deleting frees the file, takes everything of the book or (when it fails)
  nothing, files left by a crash are cleaned up at launch, and everything works
  when OPFS is unavailable
- *turning* (Pixel 7 emulation): real touch gestures — slow, wobbly and quick
  taps, flicks, paused and cancelled swipes — each turn exactly one page (or
  none); the first-time guide; right-to-left books; reduced motion;
  quick turns, zooming and closing while a PDF page is still being drawn
- *typography*: every bundled font loads (Latin and Hebrew letters), line spacing
  and size apply over the book's own styles and are remembered; the page
  fills the screen in EPUB, PDF and TXT and the bars leave it alone
- *pages*: page numbers run 1 to N in steps of 1 through whole books (English,
  Hebrew, large type), survive bar taps, rotation and reopening, and are counted
  without slowing page turns in a 60-chapter book
- *goto*: go to a page or percentage by number, in EPUB, PDF and TXT; Contents
  marks the current chapter and opens at it
- *contents*: the page number beside each entry in Contents is the page it leads
  to (English, Hebrew, sub-headings, bigger text, after reopening)
- *back*: Back closes one layer at a time and never leaves the app from inside a
  book — also right after launch with no touch, without `CloseWatcher`, on a
  double-tapped arrow, and while a book is still loading
- *awake*: the screen lock is held while reading and released when idle, closed
  or refused
- *days* (fake clock): reading time counts for the reader's own day, in Israel
  after midnight and in New York in the evening; streaks continue over midnight
  and over clock changes
- *finished*: the Finished section — marking by hand, reading to the end,
  folding and searching
- *export*: author names in every form an EPUB can give them, repair of ones
  stored wrongly before; downloading and sharing a book from its card and from
  the reader, including cancelled and refused shares (the share sheet is stubbed)
- *help_pages*, *help_limits* (stubbed translators): sentence and whole-page
  translations, from the first line of a page to the last; positions, highlights,
  page numbers, search and read-aloud are the same with and without them; nothing goes online while the on-device
  translator is in use; the online fallback and its daily limit
- *visits* (stubbed GoatCounter): one count per day with nothing about the books
  in it, the switch that stops it, a retry when it was blocked, and no trace of it
  without a site code (simulated, so it also holds for the live build)
- *scripts*: books with code in their pages (inline scripts, event handlers,
  nested frames; reflowable and fixed-layout) open and turn pages, and none of
  that code runs, neither when the book is added nor when it is read
- *aloud* (stubbed speech): read aloud starts at the page in view, pauses and
  resumes, speaks whole sentences in the book's language (English, Hebrew, none
  or a wrong one given), says when there is no voice for it and how to add one (Android,
  iPhone); the sentence is
  marked without selecting it, so taps and the reader's own selection still work;
  choosing a voice; correcting how a word is said, follows into the next chapter and stops at the end of the book
- *aloud_bar* (stubbed speech, a clock moved forward): the speed repeats the
  sentence and is remembered; the sleep timer finishes the sentence, saves the
  place and releases the screen; the end of a chapter, also of one split over
  files; the bar fits a small phone in both languages and covers no other
- *covers*: a PDF's first page is its cover, its title and author are used unless
  they are junk; PDFs already in the library get covers at launch, and damaged or
  deleted ones don't get in the way
- *errors*: damaged books lead back to the library with a message, also at
  launch; unsupported files and failed saves are named and don't stop the other
  files, in imports, shares and Drive restores

`node tests/check_i18n.mjs` (also run in CI) verifies that every language has
the same keys and that every key used in the app exists.

**Update resilience:** the service worker uses `skipWaiting` + `clientsClaim`
and the page reloads by itself once a new build is installed, then says that it
was updated. The version (date and id of the commit) is at the bottom of the
settings tab and of the Drive sync window, to compare devices. The database releases its connection on
`versionchange` so schema upgrades are never blocked by an old tab.

```bash
python3 tests/make_fixtures.py   # builds tests/fixtures/*.epub|.pdf (once)
npm run build && npm run preview -- --port 4173 &
python3 tests/e2e_read.py        # expects the preview server on :4173
# only some journeys: python3 tests/e2e_read.py <base_url> storage upgrade
# faster, 3 journeys at a time: python3 tests/e2e_read.py <base_url> --jobs 3
# only part 2 of 4, as CI does: python3 tests/e2e_read.py <base_url> --jobs 3 --shard 2/4
```

Requires `playwright` + its chromium (`pip install -r tests/requirements.txt`,
then `python3 -m playwright install chromium`).

## Architecture

```
index.html
└── src/
    ├── main.js                  app shell: routing, theming, sheet/TOC, slider,
    │                            immersive mode, progress, keyboard nav
    ├── db.js                    IndexedDB (books/files/state) — on-device only
    ├── filestore.js             book files in OPFS
    ├── back.js                  Back button (phone, arrow, Escape)
    ├── wake-lock.js             keeps the screen on while reading
    ├── visit-count.js           one anonymous "opened" a day (GoatCounter)
    ├── fonts.js                 bundled reading fonts (Fontsource, OFL)
    ├── i18n.js, i18n/           UI strings per language + shell direction
    ├── library.js               library grid, import (click + drag&drop), delete
    ├── entitlement.js           license JWT verification (Web Crypto)  [Phase 3]
    ├── engines/
    │   ├── foliate-engine.js    EPUB/MOBI/FB2/CBZ via <foliate-view>
    │   ├── page-counter.js      real page counts, laid out in the background
    │   ├── pdf-engine.js        PDF via pdf.js (canvas crossfade, pinch zoom)
    │   └── text-engine.js       TXT/Markdown scrollable reader
    ├── vendor/foliate-js/       vendored engine (patches documented in VENDORED.md)
    └── styles.css
```

**Storage model:** book files live in OPFS (the origin private file system);
IndexedDB holds the metadata, reading state and a pointer to each file.
Libraries from before OPFS migrate in the background at launch — a blob is
replaced only once its copy is verified. Browsers that can't write OPFS from
a page keep using IndexedDB blobs. A book is deleted in one transaction, then its
file; a file that a crash left without a book is removed at a later launch, once
it is a day old. `navigator.storage.persist()` is requested
to prevent eviction. Migration is one-way: `getFile` in `src/db.js` must keep
reading both forms, and builds from before OPFS can't open migrated books.

**Privacy model:** books stay on the device; there is no server of ours. What
can go online, and only when the reader asks for it: Drive sync (to the user's
own Google Drive), dictionary look-ups (the word), and translation where the
browser has no built-in translator (the selected or tapped text, to MyMemory).
One thing goes online by itself, until the reader turns it off: once a day the
live app tells GoatCounter that it was opened (see *Visitor counter*); nothing
about the reader's books is in it.

## Roadmap

- [x] Phase 1 — MVP: EPUB/PDF/CBZ/TXT, library, themes, offline PWA, progress
- [x] Phase 2 — mobile & reader UX: responsive shell (safe areas), tap zones,
      TOC sheet, in-reader settings (font size/theme), seek bar, immersive
      mode, smooth PDF turns; foliate-js vendored + patched (see VENDORED.md)
- [x] v0.3 — power reader: full-text search (EPUB *and* PDF), quotes/
      highlights + Markdown export, bookmarks, read-aloud TTS, footnote
      popups, dictionary lookup, reading-time stats, library sort/search +
      continue-reading banner, single-page layout on all screens, fit-page
      PDF scaling, mouse-wheel page turns, duplicate-proof imports, PWA
      update resilience
- [ ] Phase 2c — Drive sync + cloud TTS (premium, one-time purchase, tied to
      your Google account): full library backup to the user's own Drive,
      restore on any device, multilingual natural voices. Client-only Drive
      access (zero server storage); the license backend is the only server
      piece (small worker or merchant-of-record)
- [ ] Phase 3 — business: OAuth accounts, Stripe subscriptions, JWT entitlement
      licensing, Tauri desktop shell

## License

MIT — see [LICENSE](LICENSE). Engine licenses: foliate-js (MIT), pdf.js (Apache-2.0).
Bundled fonts: SIL OFL 1.1, see [public/licenses/fonts.txt](public/licenses/fonts.txt).
DjVu/CBR additions later will be GPL/AGPL — decide before shipping a closed product.
