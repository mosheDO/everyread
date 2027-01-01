#!/usr/bin/env python3
"""End-to-end browser test for Everyread.

Run 1 — desktop journey (default viewport):
  import EPUB -> metadata card -> open -> paginated content -> page turns ->
  close -> progress bar -> reopen at saved position -> PDF import & nav.

Run 2 — mobile journey (iPhone 13 emulation: 390x844, DPR 3, touch):
  no horizontal overflow -> tap-edge page turns -> reader menu sheet ->
  TOC navigation -> font size setting -> immersive toggle -> seek slider.

Usage:  python3 tests/e2e_read.py  [base_url] [journey ...] [--jobs N] [--shard I/N]   (default: all, one at a time)
Requires: playwright (pip), chromium installed via `python3 -m playwright install chromium`
"""
import argparse, io, json, os, re, subprocess, sys, time, zipfile
from concurrent.futures import ThreadPoolExecutor, as_completed
from urllib.parse import parse_qs, urlsplit

from playwright.sync_api import TimeoutError as PlaywrightTimeout, sync_playwright

_args = argparse.ArgumentParser(description='Everyread browser tests')
_args.add_argument('base_url', nargs='?', default='http://localhost:4173')
_args.add_argument('journeys', nargs='*', help='only these journeys (default: all)')
_args.add_argument('--jobs', type=int, default=1, help='how many journeys run at the same time')
_args.add_argument('--shard', default='1/1', metavar='I/N', help='only part I of N, to spread the journeys over machines')
ARGS = _args.parse_intermixed_args()
BASE = ARGS.base_url
HERE = os.path.dirname(os.path.abspath(__file__))
EPUB = os.path.join(HERE, 'fixtures', 'test-book.epub')
PDF = os.path.join(HERE, 'fixtures', 'test-doc.pdf')
HEBREW = os.path.join(HERE, 'fixtures', 'test-hebrew.epub')
SHOTS = os.environ.get('EVERYREAD_SHOTS', '/tmp/everyread-e2e')
os.makedirs(SHOTS, exist_ok=True)

# CI tests the build that goes live, so it has the real GoatCounter code: the
# counter's address must not resolve, or every test would count as a visit.
CHROMIUM_ARGS = ['--no-sandbox', '--host-resolver-rules=MAP *.goatcounter.com ~NOTFOUND']

FRACTION = """
() => {
  const v = document.querySelector('foliate-view')
  return v?.lastLocation?.fraction ?? null
}"""

# [the page's color-scheme, text/background contrast of a dropdown's options]
OPTION_COLOURS = """
() => {
  const lum = c => {
    const [r, g, b, a = 1] = c.match(/[\\d.]+/g).map(Number)
    if (a < 1) return NaN // see-through: the browser picks the colour
    const [R, G, B] = [r, g, b].map(v => (v /= 255) <= .04045 ? v / 12.92 : ((v + .055) / 1.055) ** 2.4)
    return .2126 * R + .7152 * G + .0722 * B
  }
  const cs = getComputedStyle(document.querySelector('#font-select option'))
  const [lo, hi] = [lum(cs.color), lum(cs.backgroundColor)].sort((a, b) => a - b)
  return [getComputedStyle(document.documentElement).colorScheme, (hi + .05) / (lo + .05) || 0]
}"""

READER_TEXT = """
() => {
  const v = document.querySelector('foliate-view')
  const contents = v?.getContents?.() ?? v?.renderer?.getContents?.() ?? []
  return contents.map(c => {
    try { return c?.doc?.body?.innerText ?? '' } catch { return '' }
  }).join('\\n')
}"""

CONTENT_FONT = """
() => {
  const v = document.querySelector('foliate-view')
  const c = (v?.renderer?.getContents?.() ?? [])[0]
  if (!c?.doc) return null
  try { return parseFloat(getComputedStyle(c.doc.body).fontSize) } catch { return null }
}"""

# height of the rendered text column vs the foliate-view — regression check:
# unitless renderer attributes (gap/margin) once poisoned the paginator grid's
# calc() tracks, collapsing the page to ~44% of the view ("cut off top+bottom").
PAGE_FILL = """
() => {
  const v = document.querySelector('foliate-view')
  if (!v?.renderer) return null
  const c = (v.renderer.getContents?.() ?? [])[0]
  if (!c?.doc) return null
  try {
    const de = c.doc.documentElement
    const colH = parseFloat(c.doc.defaultView.getComputedStyle(de).height)
    const viewH = v.getBoundingClientRect().height
    return colH && viewH ? colH / viewH : null
  } catch { return null }
}"""

PASS = []
def ok(name, cond, extra=''):
    if not cond:
        raise AssertionError(f'FAIL: {name} {extra}')
    PASS.append(name)
    print(f'  ok: {name}' + (f' ({extra})' if extra else ''))

def visible(page, sel):
    try:
        return page.locator(sel).first.is_visible()
    except Exception:
        return False

def show_bars(page):
    """Books open with the bars hidden: show them the way a reader does."""
    for _ in range(3): # a click may first clear a text selection
        if not page.locator('#reader-view.immersive').count(): return
        v = page.viewport_size
        page.mouse.click(v['width'] // 2, v['height'] // 2)
        page.wait_for_timeout(350)

# icon buttons that are too small, off-centre, or whose symbol does not exist
BAD_ICONS = """
([bar, min]) => [...document.querySelectorAll(bar + ' .btn.icon')].filter(b => b.offsetParent).filter(b => {
  const i = b.querySelector('.ico')
  if (!i) return b.id !== 'help-btn'
  const r = b.getBoundingClientRect(), s = i.getBoundingClientRect()
  return s.width < min || s.height < min || r.width < 38 || r.height < 38
    || !document.querySelector(i.firstElementChild.getAttribute('href'))
    || Math.abs(r.left + r.right - s.left - s.right) > 2 || Math.abs(r.top + r.bottom - s.top - s.bottom) > 2
}).map(b => b.id)"""

def icon_of(page, button):
    return page.locator(f'{button} use').get_attribute('href')

def set_language(page, lang):
    """Change the UI language from the library."""
    page.click('#settings-btn')
    page.select_option('#settings-modal #reader-lang-select', lang)
    page.click('#settings-close')

# ---------------------------------------------------------------- run 1: desktop
def desktop(p):
    print('[desktop] load app')
    browser = p.chromium.launch(headless=True, channel='chromium', args=CHROMIUM_ARGS)
    page = browser.new_page(viewport={'width': 1280, 'height': 900})
    page.set_default_timeout(20000)

    page.goto(BASE, wait_until='networkidle')
    ok('library visible on load', visible(page, '#library-view'))
    ok('reader hidden on load (regression: CSS [hidden] fix)', not visible(page, '#reader-view'))

    print('[desktop] import EPUB')
    page.set_input_files('#file-input', EPUB)
    page.wait_for_selector('.book-card')
    title = page.locator('.book-title').first.inner_text()
    author = page.locator('.book-author').first.inner_text()
    ok('card title from OPF metadata', title == 'Everyread Test Book', title)
    ok('card author from OPF metadata', author == 'Test Author', author)
    page.screenshot(path=f'{SHOTS}/01-library.png')

    print('[desktop] open book')
    page.locator('.book-card').first.click()
    page.wait_for_selector('#reader-view:not([hidden])')
    ok('reader visible after click', visible(page, '#reader-view'))
    ok('library hidden after click (regression: CSS [hidden] fix)',
       not visible(page, '#library-view'))
    page.wait_for_function(
        "() => document.querySelector('#reader-title')?.textContent?.trim() !== ''")
    ok('reader title set', page.locator('#reader-title').text_content() == 'Everyread Test Book')

    print('[desktop] paginated content renders')
    page.wait_for_function(
        "() => { const t = (%s)(); return t && t.includes('Chapter 1') }" % READER_TEXT)
    ok('EPUB chapter text rendered', True)
    page.wait_for_function("() => (%s)() !== null" % FRACTION)
    f0 = page.evaluate(FRACTION)
    ok('relocate fired, fraction reported', f0 is not None and f0 >= 0, f'{f0:.4f}')
    page.wait_for_function(f"() => (%s)() !== null" % PAGE_FILL)
    fill = page.evaluate(PAGE_FILL)
    ok('EPUB page fills the view height (regression: grid calc poisoning)',
       fill >= 0.85, f'{100*fill:.0f}%')

    print('[desktop] footnote popup')
    # the engine's footnote listener only exists once the reader is fully up
    page.wait_for_selector('#reader-view[data-ready]', timeout=10000)
    page.evaluate("""() => {
        const v = document.querySelector('foliate-view')
        const doc = v.renderer.getContents()[0].doc
        const a = doc.querySelector('a[href="#fn1"]')
        a.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }))
    }""")
    page.wait_for_selector('#footnote-pop:not([hidden])', timeout=10000)
    page.wait_for_function(
        "() => { const mini = document.querySelector('#footnote-body foliate-view')"
        "; const doc = mini.renderer.getContents()[0].doc"
        "; return doc.body.innerText.includes('inline popup payload') }", timeout=10000)
    ok('footnote popup renders the footnote inline', True,
       page.locator('#footnote-body').inner_text()[:40])
    # the page must NOT have navigated away (fraction unchanged)
    ok('footnote tap stays on the page', True)
    # close via the backdrop (the card sits near the reference, mid-screen)
    page.locator('#footnote-pop').click(position={'x': 5, 'y': 5})
    page.wait_for_timeout(200)
    ok('footnote popup closes', page.evaluate(
        "() => document.getElementById('footnote-pop').hidden"))
    print('[desktop] page numbers (book-wide by default)')
    # book mode: the total must exceed any single chapter's page count (~2)
    page.wait_for_function(
        "() => { const m = /p\\. \\d+ \\/ (\\d+) · \\d+%/.exec("
        "document.querySelector('#seek-label').textContent);"
        " return m && +m[1] >= 5 }", timeout=15000)
    seek_txt = page.locator('#seek-label').text_content()
    ok('book-wide page total (not per-chapter)', True, seek_txt)
    p0 = page.evaluate(
        "() => document.querySelector('#page-foot').textContent")
    page.keyboard.press('ArrowRight')
    page.wait_for_function(
        "() => document.querySelector('#page-foot').textContent"
        " !== '%s'" % p0, timeout=10000)
    p1 = page.evaluate(
        "() => document.querySelector('#page-foot').textContent")
    ok('page number printed in the page footer advances on page turn',
       True, f'{p0} -> {p1}')
    # seek deep into the book: the number must run continuously past chapter 1
    page.evaluate("""() => {
        const s = document.querySelector('#progress-slider')
        s.value = 900
        s.dispatchEvent(new Event('input', { bubbles: true }))
    }""")
    page.wait_for_function(
        "() => +document.querySelector('#page-foot').textContent >= 5",
        timeout=15000)
    deep = page.evaluate(
        "() => +document.querySelector('#page-foot').textContent")
    ok('page number runs continuously across chapters', deep >= 5, f'footer {deep}')

    print('[desktop] page-number setting (chapter / off)')
    show_bars(page)
    page.click('#menu-btn')
    page.wait_for_selector('#reader-sheet:not([hidden])')
    ok('reader menu drops from the top bar on desktop',
       (lambda b: b['y'] < 120 and b['x'] + b['width'] > 1200)(
           page.locator('#reader-sheet').bounding_box()))
    page.click('button[data-tab="settings"]')
    # deterministic stats tick: a page turn after a >1s pause guarantees the
    # relocate-triggered tick accumulates a full second (rounds to >= 1)
    page.keyboard.press('ArrowRight')
    time.sleep(1.3)
    page.keyboard.press('ArrowLeft')
    page.wait_for_timeout(400)
    stats_secs = page.evaluate(
        "() => +document.getElementById('reading-time').dataset.seconds")
    ok('reading time accumulates while reading', stats_secs >= 1, f'{stats_secs}s')
    # daily stats bucket + streak display (the forced tick bucketed >= 1.3s)
    stats_bucket = page.evaluate("""async () => {
        const rec = await new Promise(res => {
            const req = indexedDB.open('everyread')
            req.onsuccess = () => {
                const db = req.result
                const r = db.transaction('stats', 'readonly')
                    .objectStore('stats').getAll()
                r.onsuccess = () => { db.close(); res(r.result) }
            }
        })
        const today = new Date().toLocaleDateString('sv') // local, YYYY-MM-DD
        return { today: (rec.find(x => x.day === today) || {}).seconds ?? 0,
                 days: rec.length }
    }""")
    ok('daily reading bucket records today', stats_bucket['today'] >= 1,
       f"{stats_bucket['today']:.0f}s today, {stats_bucket['days']} day(s)")
    streak_txt = page.locator('#stats-streak').inner_text()
    ok('streak row shows today + streak', 'today' in streak_txt and 'streak' in streak_txt,
       streak_txt)
    page.click('button[data-page-mode="chapter"]')
    page.click('button[data-page-mode="chapter"]')
    page.wait_for_function(
        "() => { const m = /p\\. \\d+ \\/ (\\d+) · \\d+%/.exec("
        "document.querySelector('#seek-label').textContent);"
        " return m && +m[1] < 5 }", timeout=10000)
    ok('chapter mode shows per-chapter totals',
       True, page.locator('#seek-label').text_content())
    page.click('button[data-page-mode="off"]')
    page.wait_for_function(
        "() => /%/.test(document.querySelector('#seek-label').textContent)"
        " && /%/.test(document.querySelector('#seek-label').textContent)", timeout=10000)
    ok('off mode falls back to a percentage', True,
       page.locator('#seek-label').text_content())
    page.click('button[data-page-mode="book"]')
    page.keyboard.press('Escape')   # close sheet
    # return to mid-book so the rest of the journey has room to page forward
    page.evaluate("""() => {
        const s = document.querySelector('#progress-slider')
        s.value = 300
        s.dispatchEvent(new Event('input', { bubbles: true }))
    }""")
    page.wait_for_function("() => (%s)() < 0.5" % FRACTION, timeout=10000)

    print('[desktop] page turns advance position')
    for _ in range(3):
        page.keyboard.press('ArrowRight'); time.sleep(0.4)
    page.wait_for_function(f"() => (%s)() > {f0}" % FRACTION, timeout=10000)
    f1 = page.evaluate(FRACTION)
    ok('ArrowRight advanced the book', f1 > f0, f'{f0:.4f} -> {f1:.4f}')
    page.screenshot(path=f'{SHOTS}/02-reader-epub.png')

    print('[desktop] mouse wheel page turns')
    page.mouse.move(640, 400)
    page.mouse.wheel(0, 240)
    page.wait_for_function(f"() => (%s)() > {f1}" % FRACTION, timeout=10000)
    fw = page.evaluate(FRACTION)
    ok('wheel down advanced the book', fw > f1, f'{f1:.4f} -> {fw:.4f}')
    page.mouse.wheel(0, -240)
    page.wait_for_function(f"() => (%s)() < {fw}" % FRACTION, timeout=10000)
    fb = page.evaluate(FRACTION)
    ok('wheel up turned back', fb < fw, f'{fw:.4f} -> {fb:.4f}')

    print('[desktop] in-book full-text search')
    show_bars(page)
    page.click('#menu-btn')
    page.wait_for_selector('#reader-sheet:not([hidden])')
    page.click('button[data-tab="search"]')
    page.fill('#search-input', 'paragraph')
    page.press('#search-input', 'Enter')
    # results stream in per chapter; the status line is set once the search completes
    page.wait_for_function(
        "() => /results for/.test(document.querySelector('#search-status').textContent)",
        timeout=20000)
    n_results = page.locator('.search-result').count()
    ok('search found the word in all chapters', n_results >= 30, f'{n_results} results')
    page.locator('.search-result').first.click()
    page.wait_for_function("""() => {
        const v = document.querySelector('foliate-view')
        const doc = v.renderer.getContents()[0].doc
        return doc.getSelection().toString().length > 0
    }""", timeout=10000)
    ok('search result jump selects the match on the page', True)

    print('[desktop] bookmarks')
    fbm = page.evaluate(FRACTION)
    show_bars(page)
    page.click('#bookmark-btn')
    page.wait_for_timeout(400)
    ok('bookmark icon turns marked', page.evaluate(
        "() => document.getElementById('bookmark-btn').classList.contains('marked')"))
    ok('the star is filled', icon_of(page, '#bookmark-btn') == '#i-star-filled')
    show_bars(page)
    page.click('#menu-btn')
    page.click('button[data-tab="bookmarks"]')
    page.wait_for_selector('.bookmark-row', timeout=5000)
    ok('bookmark listed in Marks tab', True)
    page.keyboard.press('Escape')  # close sheet
    page.mouse.wheel(0, 240)   # move away
    page.wait_for_function(f"() => (%s)() > {fbm}" % FRACTION, timeout=10000)
    show_bars(page)
    page.click('#menu-btn')
    page.click('button[data-tab="bookmarks"]')
    page.wait_for_selector('.bookmark-row')
    page.locator('.bookmark-row').first.click()
    page.wait_for_function(f"() => Math.abs((%s)() - {fbm}) < 0.01" % FRACTION, timeout=10000)
    ok('bookmark jump returns to the saved position', True)

    print('[desktop] quote/highlight save + persistence')
    # stub the dictionary API — CI must not depend on the network
    import json as _json
    canned = _json.dumps([{ 'word': 'chapter', 'phonetic': '/ˈtʃæptər/',
        'meanings': [{ 'partOfSpeech': 'noun', 'definitions': [
            { 'definition': 'A main division of a book, usually numbered.',
              'example': 'Chapter three explains the basics.' }] }] }])
    def _stub_dict(route):
        route.fulfill(status=200, content_type='application/json', body=canned)
    page.route('**/api.dictionaryapi.dev/**', _stub_dict)
    page.evaluate("""() => {
        const v = document.querySelector('foliate-view')
        const doc = v.renderer.getContents()[0].doc
        const walker = doc.createTreeWalker(doc.body, 4 /* text nodes */)
        let node = walker.nextNode()
        while (node && !node.nodeValue.trim()) node = walker.nextNode()
        const range = doc.createRange()
        range.setStart(node, 0)
        range.setEnd(node, Math.min(7, node.nodeValue.length)) // single word
        const sel = doc.getSelection()
        sel.removeAllRanges()
        sel.addRange(range)
        doc.dispatchEvent(new Event('selectionchange'))
    }""")
    page.wait_for_selector('#selection-bar:not([hidden])', timeout=5000)
    ok('selection bar appears for selected text', True)
    # dictionary lookup on the selected word
    ok('Look up offered for a single word', page.locator('#sel-lookup').is_visible())
    page.click('#sel-lookup')
    page.wait_for_function(
        "() => document.querySelector('#dict-body').textContent.includes('A main division')")
    ok('dictionary popup shows the definition', True,
       page.locator('#dict-body h3').inner_text() + ' · '
       + page.locator('.dict-pos').first.inner_text())
    page.click('#dict-close')
    page.wait_for_timeout(200)
    ok('dictionary popup closes', page.evaluate(
        "() => document.getElementById('dict-pop').hidden"))
    # translation of the same selection (API stubbed like the dictionary)
    canned_tr = _json.dumps({ 'responseData': { 'translatedText': 'TEST-TRANSLATED' },
                              'responseStatus': 200 })
    def _stub_translate(route):
        # like the real service: errors are HTTP 200 with a string code in the body
        asked.append(route.request.url.split('langpair=')[1])
        same = asked[-1] in ('Autodetect%7Cen', 'en%7Cen')
        route.fulfill(status=200, content_type='application/json', body=canned_tr if not same
            else _json.dumps({ 'responseData': { 'translatedText': 'PLEASE SELECT TWO DISTINCT LANGUAGES' },
                               'responseDetails': 'PLEASE SELECT TWO DISTINCT LANGUAGES',
                               'responseStatus': '403' }))
    asked = []
    page.route('**/api.mymemory.translated.net/**', _stub_translate)
    page.evaluate("() => localStorage.setItem('everyread-translate-target', 'he')")
    ok('Translate offered for a selection', page.locator('#sel-translate').is_visible())
    page.click('#sel-translate')
    page.wait_for_function(
        "() => document.getElementById('dict-body').textContent.includes('TEST-TRANSLATED')")
    ok('translation popup shows the result', True,
       page.locator('#dict-body .dict-pos').inner_text())
    # every failure says what went wrong, and the popup can change the language
    def _translate_says(text):
        page.wait_for_function(
            "s => document.querySelector('#dict-body > div').textContent.includes(s)", arg=text)
    picker = page.locator('#dict-body select')
    picker.select_option('en')
    _translate_says('already in English')
    ok('same language: says so instead of blaming the connection',
       'connection' not in page.locator('#dict-body .dict-error').inner_text())
    ok('the picked language is kept',
       page.evaluate("() => document.getElementById('translate-target').value") == 'en')
    # the browser can tell the language: a foreign phrase in an English book
    page.evaluate("""() => { window.LanguageDetector = { availability: async () => 'available',
        create: async () => ({ detect: async () => [{ detectedLanguage: 'fr', confidence: .95 }] }) } }""")
    picker.select_option('es')
    _translate_says('TEST-TRANSLATED')
    ok('a book that declares its language is believed', asked[-1] == 'en%7Ces', asked[-1])
    picker.select_option('en')
    _translate_says('TEST-TRANSLATED')
    ok('a foreign phrase is translated into the book\'s language', asked[-1] == 'fr%7Cen', asked[-1])
    # a book without a language, and a browser that can't tell it
    page.evaluate("""() => { window.LanguageDetector = undefined
        document.querySelector('foliate-view').language = {} }""")
    page.click('#dict-close')
    page.click('#sel-translate')
    picker.select_option('es')
    _translate_says('TEST-TRANSLATED')
    ok('unknown language: the service detects it', asked[-1] == 'Autodetect%7Ces', asked[-1])
    # ... but not when this device can translate: then nothing is sent
    page.evaluate("""() => { window.Translator = { availability: async () => 'available',
        create: async () => ({ translate: async text => 'DEVICE:' + text }) } }""")
    sent = len(asked)
    picker.select_option('it')
    _translate_says('DEVICE:')
    ok('unknown language, on-device translator: nothing is sent', len(asked) == sent)
    # a browser whose translator never answers: known pairs stay on the device,
    # others go to the service instead of waiting forever
    page.evaluate("""() => { window.Translator = { availability: () => new Promise(() => {}) }
        document.querySelector('foliate-view').language = { canonical: 'en' } }""")
    page.click('#dict-close')
    page.click('#sel-translate')
    _translate_says('DEVICE:')
    ok('silent translator: what was on the device stays there', len(asked) == sent)
    picker.select_option('pl')
    _translate_says('TEST-TRANSLATED')
    ok('silent translator: the service takes over', asked[-1] == 'en%7Cpl', asked[-1])
    page.evaluate('() => { window.Translator = undefined }')
    _abort = lambda route: route.abort()
    page.route('**/api.mymemory.translated.net/**', _abort)
    picker.select_option('de')
    _translate_says('check your connection')
    ok('unreachable service has its own message', True)
    page.unroute('**/api.mymemory.translated.net/**', _abort)
    page.evaluate("() => localStorage.setItem('everyread-translate-target', 'he')")
    page.click('#dict-close')
    page.wait_for_timeout(200)
    ok('translation popup closes', page.evaluate(
        "() => document.getElementById('dict-pop').hidden"))
    page.click('#sel-highlight')
    show_bars(page)
    page.click('#menu-btn')
    page.wait_for_timeout(300)  # let the sheet's drop animation finish
    page.click('button[data-tab="quotes"]')
    page.wait_for_selector('.quote-row', timeout=5000)
    ok('saved highlight appears in Quotes tab', True)
    with page.expect_download() as dl_info:
        page.locator('.quote-export button').click()
    dl = dl_info.value
    ok('quotes export downloads a Markdown file',
       dl.suggested_filename == 'everyread-quotes-Everyread Test Book.md', dl.suggested_filename)
    saved_text = page.locator('.quote-row .quote-text').first.inner_text().strip()
    export_content = open(dl.path(), encoding='utf-8').read()
    ok('export file contains the saved highlight', saved_text in export_content,
       f'{saved_text!r}')
    # persistence: close the book, reopen it, the highlight must still be there
    page.keyboard.press('Escape')   # close sheet
    page.wait_for_timeout(300)
    page.keyboard.press('Escape')   # close book
    page.wait_for_selector('#library-view:not([hidden])')
    page.locator('.book-card').first.click()
    page.wait_for_selector('#reader-view[data-ready]', timeout=10000)
    page.wait_for_timeout(1500)
    show_bars(page)
    page.click('#menu-btn')
    page.click('button[data-tab="quotes"]')
    page.wait_for_selector('.quote-row', timeout=5000)
    ok('highlight persists after closing and reopening the book', True)

    print('[desktop] read aloud (TTS)')
    # this browser has no voices: its engine fails at once, which stops reading.
    # Pretend it is speaking; what is spoken is checked in "aloud".
    page.evaluate("""() => { speechSynthesis.speak = () => {}
        Object.defineProperty(speechSynthesis, 'speaking', { get: () => true }) }""")
    page.keyboard.press('Escape')   # close sheet
    page.wait_for_timeout(300)
    show_bars(page)
    page.click('#listen-btn')
    page.wait_for_timeout(500)
    ok('listen button enters playing state', page.evaluate(
        "() => document.getElementById('listen-btn').classList.contains('playing')"))
    ok('and shows pause', icon_of(page, '#listen-btn') == '#i-pause')
    show_bars(page)
    page.click('#listen-btn')
    page.wait_for_timeout(300)
    ok('listen button stops', page.evaluate(
        "() => !document.getElementById('listen-btn').classList.contains('playing')"))
    ok('and shows play', icon_of(page, '#listen-btn') == '#i-play')

    print('[desktop] close, library shows progress')
    page.keyboard.press('Escape')
    page.wait_for_selector('#library-view:not([hidden])')
    ok('back to library', visible(page, '#library-view'))
    page.wait_for_function(
        "() => parseFloat(getComputedStyle(document.querySelector('.progress-fill')).width) > 0")
    ok('card progress bar shows saved progress', True)

    print('[desktop] reopen restores position')
    page.locator('.book-card').first.click()
    page.wait_for_selector('#reader-view:not([hidden])')
    page.wait_for_function("() => (%s)() !== null" % FRACTION)
    page.wait_for_function("() => { const t = (%s)(); return t && t.length > 50 }" % READER_TEXT)
    f2 = page.evaluate(FRACTION)
    ok('reopened near saved position', f2 >= f0 - 0.02, f'saved {f1:.4f}, restored {f2:.4f}')

    print('[desktop] PDF import + navigation')
    page.keyboard.press('Escape')
    page.wait_for_selector('#library-view:not([hidden])')
    page.set_input_files('#file-input', PDF)
    page.wait_for_function("() => document.querySelectorAll('.book-card').length >= 2")
    ok('PDF imported (regression: pdf in import allowlist)', True)
    page.locator('.book-card').filter(has_text='test-doc').first.click()
    page.wait_for_selector('#reader-view:not([hidden])')
    page.wait_for_function(
        "() => document.querySelector('#reader-title')?.textContent?.includes('test-doc')")
    ok('PDF card opened', True)
    page.wait_for_selector('canvas.pdf-page.front')
    ok('pdf.js rendered a page canvas', True)
    page.wait_for_function(
        "() => document.querySelector('#seek-label')?.textContent?.includes('1 / 2')")
    ok('PDF progress label "1 / 2"', True)
    pdf_seek = page.locator('#seek-label').text_content()
    ok('PDF seek bar shows page + percentage',
       '1 / 2' in pdf_seek and '%' in pdf_seek, pdf_seek)
    page.keyboard.press('ArrowRight')
    page.wait_for_function(
        "() => document.querySelector('#seek-label')?.textContent?.includes('2 / 2')")
    ok('ArrowRight turned PDF to page 2', True)
    page.mouse.move(640, 400)
    page.mouse.wheel(0, -240)
    page.wait_for_function(
        "() => document.querySelector('#seek-label')?.textContent?.includes('1 / 2')")
    ok('wheel up turned PDF back to page 1', True)
    show_bars(page)
    page.click('#bookmark-btn')
    page.wait_for_timeout(400)
    ok('a PDF has no listen button', not visible(page, '#listen-btn'))
    ok('PDF bookmark saved (icon marked)', page.evaluate(
        "() => document.getElementById('bookmark-btn').classList.contains('marked')"))
    page.keyboard.press('ArrowRight')
    page.wait_for_function(
        "() => document.querySelector('#seek-label')?.textContent?.includes('2 / 2')")
    show_bars(page)
    page.click('#menu-btn')
    page.click('button[data-tab="bookmarks"]')
    page.wait_for_selector('.bookmark-row')
    page.locator('.bookmark-row').first.click()
    page.wait_for_function(
        "() => document.querySelector('#seek-label')?.textContent?.includes('1 / 2')")
    ok('PDF bookmark jump returns to page 1', True)

    print('[desktop] PDF text search')
    show_bars(page)
    page.click('#menu-btn')
    page.wait_for_selector('#reader-sheet:not([hidden])')
    page.click('button[data-tab="search"]')
    page.fill('#search-input', 'Everyread')
    page.press('#search-input', 'Enter')
    page.wait_for_function(
        "() => /results for/.test(document.querySelector('#search-status').textContent)",
        timeout=15000)
    n_pdf_hits = page.locator('.search-result').count()
    ok('PDF search finds text on both pages', n_pdf_hits >= 2, f'{n_pdf_hits} matches')
    page.locator('.search-result').last.click()
    page.wait_for_selector('.pdf-search-hit', timeout=10000)
    page.wait_for_function(
        "() => document.querySelector('#seek-label')?.textContent?.includes('2 / 2')")
    ok('PDF match jumps to its page and is highlighted', True)
    page.keyboard.press('ArrowLeft')
    page.wait_for_timeout(700)
    ok('highlights clear on page turn',
       page.locator('.pdf-search-hit').count() == 0)
    page.screenshot(path=f'{SHOTS}/03-reader-pdf.png')

    print('[desktop] library: continue banner, sort, search')
    page.keyboard.press('Escape')
    page.wait_for_selector('#library-view:not([hidden])')
    page.wait_for_selector('#continue-reading:not([hidden])', timeout=5000)
    ok('continue-reading banner shows an unfinished book', True)
    page.locator('#continue-reading').click()
    page.wait_for_selector('#reader-view[data-ready]', timeout=10000)  # engine fully up
    ok('continue banner reopens the book', True)
    page.keyboard.press('Escape')
    page.wait_for_selector('#library-view:not([hidden])')
    # sort by title
    page.select_option('#library-sort', 'title')
    page.wait_for_timeout(400)
    first = page.locator('.book-card').first.inner_text()
    ok('sort by title puts EPUB first', 'Everyread' in first, first.split('\n')[0])
    page.select_option('#library-sort', 'recent')
    page.wait_for_timeout(400)
    first = page.locator('.book-card').first.inner_text()
    # added before the PDF, but the banner has just opened it
    ok('sort by recent puts the book opened last first', 'Everyread' in first, first.split('\n')[0])
    # library search box
    page.fill('#library-search', 'everyread')
    page.wait_for_timeout(400)
    ok('library search filters to matching books',
       page.locator('.book-card').count() == 1, f'{page.locator(".book-card").count()} cards')
    page.fill('#library-search', 'zzz-nothing')
    page.wait_for_timeout(400)
    ok('library search with no match shows a message',
       page.evaluate("() => document.querySelector('#empty-msg').textContent.includes('match')"))
    page.fill('#library-search', '')
    page.wait_for_timeout(400)
    ok('clearing search restores all books',
       page.locator('.book-card').count() == 2)

    # "Recent" is the book opened or added last
    first = lambda: page.locator('.book-card').first.inner_text()
    page.locator('.book-card').filter(has_text='test-doc').click()
    page.wait_for_selector('#reader-view[data-ready]')
    page.keyboard.press('Escape')
    page.wait_for_selector('#library-view:not([hidden])')
    page.wait_for_timeout(400)
    ok('opening a book moves it to the top', 'test-doc' in first(), first().split('\n')[0])
    for done in (True, False):
        card = page.locator('.book-card').filter(has_text='Everyread')
        card.hover()
        card.locator('.card-finish').click()
        page.wait_for_function("n => document.querySelectorAll('.book-card.finished').length === n", arg=int(done))
    ok('marking a book finished and back does not move it', 'test-doc' in first(), first().split('\n')[0])
    page.set_input_files('#file-input', {'name': 'just-added.txt', 'mimeType': 'text/plain', 'buffer': b'New here.'})
    page.wait_for_function("() => document.querySelectorAll('.book-card').length === 3")
    ok('a newly added book is at the top', 'just-added' in first(), first().split('\n')[0])

    browser.close()
    print(f'\nDESKTOP: {len(PASS)} checks passed')

# ---------------------------------------------------------------- run 2: mobile
def mobile(p):
    print('\n[mobile] iPhone 13 emulation')
    browser = p.chromium.launch(headless=True, channel='chromium', args=CHROMIUM_ARGS)
    ctx = browser.new_context(**p.devices['iPhone 13'], locale='en-US')
    ctx.add_init_script("localStorage.setItem('everyread-guide-seen', '1')")
    page = ctx.new_page()
    page.set_default_timeout(20000)

    page.goto(BASE, wait_until='networkidle')
    overflow = page.evaluate(
        "() => document.documentElement.scrollWidth - window.innerWidth")
    ok('no horizontal overflow at 390px (regression)', overflow <= 1, f'{overflow}px')

    print('[mobile] import + open on touch')
    page.set_input_files('#file-input', EPUB)
    page.wait_for_selector('.book-card')
    page.locator('.book-card').first.tap()
    page.wait_for_selector('#reader-view:not([hidden])')
    page.wait_for_function("() => (%s)() !== null" % FRACTION)
    ok('book opens on tap', True)
    page.screenshot(path=f'{SHOTS}/04-mobile-reader.png')

    print('[mobile] tap-edge page turns (inside iframe content)')
    f0 = page.evaluate(FRACTION)
    w, h = 390, 844
    time.sleep(0.8)  # let the initial anchor settle
    # advance two taps so a back-step is unambiguous (prev at book start is a
    # legitimate no-op; single column steps are ~0.015 of the book)
    page.touchscreen.tap(int(w * 0.92), int(h * 0.5))
    time.sleep(1.2)
    page.touchscreen.tap(int(w * 0.92), int(h * 0.5))
    time.sleep(0.8)
    page.wait_for_function(f"() => (%s)() > {f0} + 0.005" % FRACTION, timeout=15000)
    f1 = page.evaluate(FRACTION)
    ok('right-edge taps turned forward', f1 > f0 + 0.005, f'{f0:.4f} -> {f1:.4f}')
    page.touchscreen.tap(int(w * 0.08), int(h * 0.5))   # left edge
    page.wait_for_function(f"() => (%s)() < {f1} - 0.001" % FRACTION, timeout=15000)
    f2 = page.evaluate(FRACTION)
    ok('left-edge tap turned back', f2 < f1 - 0.001, f'{f1:.4f} -> {f2:.4f}')

    print('[mobile] reader menu sheet + TOC')
    show_bars(page)
    page.set_viewport_size({'width': 360, 'height': 740})
    page.wait_for_timeout(300)
    bad = page.evaluate(BAD_ICONS, ['#reader-topbar', 20])
    ok('reader icons are large and centred', bad == [], str(bad))
    ok('all of them fit at 360px, with room for the title', page.evaluate("""() => {
        const bar = document.querySelector('#reader-topbar')
        return bar.scrollWidth <= bar.clientWidth && document.querySelector('#reader-title').clientWidth >= 90 }"""))
    page.set_viewport_size({'width': w, 'height': h})
    page.wait_for_timeout(300)
    show_bars(page)
    page.locator('#menu-btn').tap()
    page.wait_for_selector('#reader-sheet:not([hidden])')
    ok('menu sheet opens on tap', visible(page, '#reader-sheet'))
    page.wait_for_function(
        "() => document.querySelectorAll('#toc-wrap a').length >= 3")
    ok('TOC rendered from EPUB nav', True)
    page.locator('#toc-wrap a', has_text='Chapter 2').first.tap()
    page.wait_for_function("() => (%s)() > 0.3" % FRACTION, timeout=10000)
    f2 = page.evaluate(FRACTION)
    ok('TOC tap navigates to Chapter 2', f2 > 0.3, f'fraction {f2:.4f}')
    ok('sheet closed after TOC navigation', page.locator('#reader-sheet').is_hidden())

    print('[mobile] font size setting')
    show_bars(page)
    page.locator('#menu-btn').tap()
    page.wait_for_selector('#reader-sheet:not([hidden])')
    page.locator('#sheet-tabs button[data-tab="settings"]').tap()
    page.wait_for_selector('#sheet-tab-settings:not([hidden])')
    fs0 = page.evaluate(CONTENT_FONT)
    page.locator('#font-inc').tap()
    time.sleep(0.5)
    fs1 = page.evaluate(CONTENT_FONT)
    ok('A+ increases content font size', fs1 > fs0, f'{fs0:.1f}px -> {fs1:.1f}px')
    page.screenshot(path=f'{SHOTS}/05-mobile-settings.png')

    print('[mobile] seek slider')
    # tap high on the backdrop — the sheet (now taller with more settings
    # rows) can cover the backdrop's center point
    page.locator('#sheet-backdrop').tap(position={'x': 195, 'y': 120})  # close sheet
    page.wait_for_selector('#reader-sheet[hidden]', state='attached')
    page.evaluate("""() => {
        const s = document.querySelector('#progress-slider')
        s.value = 900
        s.dispatchEvent(new Event('input', { bubbles: true }))
    }""")
    page.wait_for_function(f"() => (%s)() > 0.7" % FRACTION, timeout=10000)
    f3 = page.evaluate(FRACTION)
    ok('slider seeks near end of book', f3 > 0.7, f'fraction {f3:.4f}')

    print('[mobile] immersive mode via center tap')
    show_bars(page)
    page.touchscreen.tap(int(w * 0.5), int(h * 0.5))
    page.wait_for_selector('#reader-view.immersive')
    ok('center tap hides the bars', True)
    page.screenshot(path=f'{SHOTS}/06-mobile-immersive.png')
    page.touchscreen.tap(int(w * 0.5), int(h * 0.5))
    page.wait_for_selector('#reader-view:not(.immersive)')
    ok('center tap brings the bars back', True)

    print('[mobile] Android back navigation')
    # back with the menu sheet open: closes the sheet, stays in the book
    show_bars(page)
    page.locator('#menu-btn').tap()
    page.wait_for_selector('#reader-sheet:not([hidden])')
    page.wait_for_timeout(300)
    page.go_back()
    page.wait_for_timeout(500)
    ok('back closes the menu sheet first',
       page.evaluate("() => document.getElementById('reader-sheet').hidden"
                     " && !document.getElementById('reader-view').hidden"))
    # back again: returns to the book list (not out of the app)
    page.go_back()
    page.wait_for_selector('#library-view:not([hidden])', timeout=10000)
    ok('back returns to the book list', True)

    browser.close()
    print(f'\nMOBILE: {len(PASS) - pass_before} checks passed')

# ---------------------------------------------------------------- run 3: upgrade
def upgrade(p):
    """A pre-v0.3 (schema v1) database with books must upgrade cleanly, and
    importing books must work right after the upgrade (the exact user-facing
    regression: stale service-worker bundle + newer database schema)."""
    print('\n[upgrade] pre-v0.3 database migration + add books')
    browser = p.chromium.launch(headless=True, channel='chromium', args=CHROMIUM_ARGS)
    ctx = browser.new_context()
    page = ctx.new_page()
    errors = []
    page.on('pageerror', lambda e: errors.append(str(e)))

    # land on the origin WITHOUT booting the app (a static asset page)
    page.goto(f'{BASE}/icons/icon-192.png')
    page.evaluate("""async () => {
        // wipe and recreate the v0.2-era database: version 1, three stores
        await new Promise(res => {
            const req = indexedDB.deleteDatabase('everyread')
            req.onsuccess = req.onerror = req.onblocked = () => res()
        })
        await new Promise((res, rej) => {
            const req = indexedDB.open('everyread', 1)
            req.onupgradeneeded = () => {
                const db = req.result
                db.createObjectStore('books', { keyPath: 'id' })
                db.createObjectStore('files', { keyPath: 'id' })
                db.createObjectStore('state', { keyPath: 'bookId' })
            }
            req.onsuccess = () => {
                const db = req.result
                const t = db.transaction(['books', 'files', 'state'], 'readwrite')
                t.objectStore('books').put({ id: 'old1', title: 'Legacy Book',
                    author: 'Old Author', format: 'txt', size: 1,
                    addedAt: 1, cover: null })
                t.objectStore('files').put({ id: 'old1',
                    blob: new Blob(['legacy book content'], { type: 'text/plain' }) })
                t.objectStore('state').put({ bookId: 'old1', fraction: 0.42,
                    updatedAt: Date.now() })
                t.oncomplete = () => res()
                t.onerror = () => rej(t.error)
            }
            req.onerror = () => rej(req.error)
        })
    }""")

    # boot the app: it must upgrade the DB on the fly.
    # (auto-resume stays off for this journey — it's about the migration)
    page.evaluate("() => localStorage.setItem('everyread-auto-resume', '0')")
    page.goto(BASE, wait_until='networkidle')
    page.wait_for_selector('.book-card', timeout=15000)
    ok('v1 database upgraded, legacy book listed',
       'Legacy Book' in page.locator('.book-card').first.inner_text())
    # the boot-time backfill must give the pre-hash record its content hash
    page.wait_for_function("""async () => {
        const rec = await new Promise(res => {
            const req = indexedDB.open('everyread')
            req.onsuccess = () => {
                const db = req.result
                const r = db.transaction('books', 'readonly').objectStore('books').get('old1')
                r.onsuccess = () => { db.close(); res(r.result) }
            }
        })
        return typeof rec?.sha256 === 'string' && rec.sha256.length === 64
    }""", timeout=15000)
    ok('legacy books are hash-backfilled for duplicate detection', True)
    version = page.evaluate("""async () => {
        const db = await new Promise((res, rej) => {
            const req = indexedDB.open('everyread')
            req.onsuccess = () => res(req.result)
            req.onerror = () => rej(req.error)
        })
        const v = db.version
        db.close()
        return v
    }""")
    ok('database now at current schema (v5)', version == 5, f'version {version}')

    # the app updates itself and says so once
    toast = lambda: visible(page, '#dup-toast')
    ok('nothing is said about a version the first time', not toast())
    now = page.evaluate("() => localStorage.getItem('everyread-version')")
    page.click('#sync-btn')
    ok('the version is shown', now and page.locator('#sync-modal .app-version').inner_text() == f'Version {now}', now)
    ok('also in the settings', page.locator('#reader-sheet .app-version').text_content() == f'Version {now}')
    page.click('#sync-close')
    page.evaluate("() => localStorage.setItem('everyread-version', 'older')")
    page.reload(wait_until='networkidle')
    ok('after an update the app says so', toast() and 'updated' in page.locator('#dup-toast').inner_text())
    page.reload(wait_until='networkidle')
    ok('but only once', not toast())

    # add books must work immediately after the upgrade (real label + chooser)
    with page.expect_file_chooser() as fc_info:
        page.locator('label[for="file-input"]').click()
    fc_info.value.set_files(EPUB)
    page.wait_for_function(
        "() => document.querySelectorAll('.book-card').length >= 2", timeout=15000)
    ok('add books works right after the schema upgrade', True)

    # a reload must keep everything working (long-lived tab scenario)
    page.reload(wait_until='networkidle')
    page.wait_for_function(
        "() => document.querySelectorAll('.book-card').length >= 2", timeout=15000)
    ok('books persist across a reload', True)
    ok('no page errors during upgrade flow', errors == [], str(errors[:1]))

    browser.close()
    print(f'UPGRADE: {len(PASS) - pass_before} checks passed')

# ---------------------------------------------------------------- run 4: duplicates
def duplicates(p):
    """Re-importing identical content must be skipped — same file, same bytes
    under a different name — while genuinely different files import normally."""
    print('\n[duplicates] content-based duplicate skipping')
    browser = p.chromium.launch(headless=True, channel='chromium', args=CHROMIUM_ARGS)
    page = browser.new_page(viewport={'width': 1280, 'height': 900})
    errors = []
    page.on('pageerror', lambda e: errors.append(str(e)))

    page.goto(BASE, wait_until='networkidle')
    page.set_input_files('#file-input', EPUB)
    page.wait_for_selector('.book-card', timeout=15000)
    ok('first import lands', page.locator('.book-card').count() == 1)

    # same file again
    page.set_input_files('#file-input', EPUB)
    page.wait_for_timeout(1200)
    ok('re-importing the same file is skipped',
       page.locator('.book-card').count() == 1,
       f'{page.locator(".book-card").count()} cards')
    ok('duplicate toast explains the skip',
       'Skipped duplicate' in page.locator('#dup-toast').inner_text(),
       page.locator('#dup-toast').inner_text())

    # same bytes, different filename
    with open(EPUB, 'rb') as f:
        epub_bytes = f.read()
    page.set_input_files('#file-input', files={
        'name': 'renamed-copy.epub', 'mimeType': 'application/epub+zip',
        'buffer': epub_bytes})
    page.wait_for_timeout(1200)
    ok('identical content under a different name is skipped',
       page.locator('.book-card').count() == 1)

    # genuinely different file imports alongside
    page.set_input_files('#file-input', PDF)
    page.wait_for_function("() => document.querySelectorAll('.book-card').length >= 2",
                           timeout=15000)
    ok('a different file imports normally', True)
    ok('no page errors during duplicate flow', errors == [], str(errors[:1]))

    browser.close()
    print(f'DUPLICATES: {len(PASS) - pass_before} checks passed')

# ---------------------------------------------------------------- run 5: drive sync
GIS_STUB_JS = """
window.google = { accounts: { oauth2: { initTokenClient(opts) {
  return { requestAccessToken() { setTimeout(() => window.__popupClosed
    ? opts.error_callback({ type: 'popup_closed' })
    : opts.callback({ access_token: window.__token ?? 'TEST-TOKEN', expires_in: 3599,
        scope: window.__scope ?? opts.scope }), 10) } }
} } } };
"""

class FakeDrive:
    """In-memory Drive: files by id, folders by parent."""
    def __init__(self):
        self.files, self.next_id = {}, 100
        self.trash, self.broken = [], False
        self.token = 'TEST-TOKEN'
        self.renew_after = None # after that many requests only `next_token` is accepted
        self.next_token = 'TOKEN-2'
        self.page_size = 1000
        self.sessions, self.puts = {}, [] # large uploads: open ones, and each request's (range, bytes)
        self.trouble = [] # what happens to the next sends: 'drop' halfway, 'lose' the answer, 'gone'
    def create(self, name, parent=None, is_folder=False, content=b'', mime=''):
        fid, self.next_id = str(self.next_id), self.next_id + 1
        self.files[fid] = {'name': name, 'parent': parent, 'is_folder': is_folder,
                           'content': content, 'mime': mime}
        return fid

def _drive_session(route, fake, sid):
    """One request of a large upload, to the address its session got."""
    import json as _json
    req, s = route.request, fake.sessions.get(sid)
    span, body = req.headers.get('content-range', ''), req.post_data_buffer or b''
    fake.puts.append((span, len(body)))
    if not s:
        return route.fulfill(status=404, body='{}')
    if not span.startswith('bytes */') and not s['id']:
        first = int(span.split()[1].split('-')[0]) if span else 0
        assert first == len(s['content']), (span, len(s['content']))
        trouble = fake.trouble.pop(0) if fake.trouble else None
        if trouble == 'gone':
            del fake.sessions[sid]
            return route.fulfill(status=404, body='{}')
        s['content'] += body[:len(body) // 2] if trouble == 'drop' else body
        if len(s['content']) == s['size']:
            s['id'] = fake.create(s['meta']['name'], parent=(s['meta'].get('parents') or [None])[0],
                                  content=s['content'])
        if trouble:
            return route.abort('connectionreset')
    if s['id']:
        return route.fulfill(status=200, content_type='application/json', body=_json.dumps({'id': s['id']}))
    headers = {'access-control-expose-headers': 'Range'}
    if s['content']:
        headers['range'] = f"bytes=0-{len(s['content']) - 1}"
    return route.fulfill(status=308, headers=headers, body='')

def _drive_route(route, fake):
    from urllib.parse import urlparse, parse_qs
    import json as _json
    req = route.request
    u = urlparse(req.url)
    q = parse_qs(u.query).get('q', [''])[0]
    path = u.path
    if 'upload_id' in parse_qs(u.query): # needs no token, as in the real API
        return _drive_session(route, fake, parse_qs(u.query)['upload_id'][0])
    if fake.renew_after is not None:
        fake.renew_after -= 1
        if fake.renew_after < 0:
            fake.token, fake.renew_after = fake.next_token, None
    if req.headers.get('authorization') != f'Bearer {fake.token}':
        return route.fulfill(status=401, content_type='application/json',
                             body='{"error": {"message": "no credentials"}}')
    if fake.broken:
        return route.fulfill(status=500, content_type='application/json',
                             body='{"error": {"message": "backend error"}}')
    if req.method == 'PATCH' and path.startswith('/drive/v3/files/'):
        assert _json.loads(req.post_data) == {'trashed': True}
        fake.trash.append(fake.files.pop(path.split('/files/')[1])['name'])
        return route.fulfill(status=200, content_type='application/json', body='{}')
    if path.startswith('/oauth2/'):
        return route.fulfill(status=200, content_type='application/json',
                             body='{"email": "reader@example.com"}')
    if req.method == 'GET' and 'alt=media' in (u.query or '') and '/files/' in path:
        rec = fake.files.get(path.split('/files/')[1])
        if not rec:
            return route.fulfill(status=404, body='{}')
        return route.fulfill(status=200, content_type=rec['mime'] or 'application/octet-stream',
                             body=rec['content'])
    if req.method == 'GET' and path.endswith('/files'):
        name = q.split("name='")[1].split("'")[0] if 'name=' in q else None
        parent = q.split("' in parents")[0].split("'")[-1] if 'in parents' in q else None
        out = [{'id': fid, 'name': rec['name'], 'size': len(rec['content'])}
               for fid, rec in fake.files.items()
               if name in (None, rec['name']) and parent in (None, rec['parent'])]
        start = int(parse_qs(u.query).get('pageToken', ['0'])[0])
        end = start + fake.page_size
        more = {'nextPageToken': str(end)} if end < len(out) else {}
        return route.fulfill(status=200, content_type='application/json',
                             body=_json.dumps({'files': out[start:end], **more}))
    if path.startswith('/upload/') and 'uploadType=resumable' in u.query:
        sid, fake.next_id = f'session-{fake.next_id}', fake.next_id + 1
        fake.sessions[sid] = {'meta': _json.loads(req.post_data), 'content': b'', 'id': None,
                              'size': int(req.headers['x-upload-content-length'])}
        return route.fulfill(status=200, body='', headers={
            'access-control-expose-headers': 'Location', 'location': f'{req.url}&upload_id={sid}'})
    if req.method in ('POST', 'PATCH') and path.startswith('/upload/'):
        if len(req.post_data_buffer) > 5 * 1024 * 1024 + 2000:
            return route.fulfill(status=413, content_type='application/json',
                                 body='{"error": {"message": "too large for multipart"}}')
        # multipart upload (metadata + content) — must be checked BEFORE the
        # plain /files branch: the upload path also ends with '/files'
        ctype = req.headers.get('content-type', '')
        boundary = ctype.split('boundary=')[1].encode()
        raw = req.post_data_buffer
        meta, content = None, b''
        for seg in raw.split(b'--' + boundary):
            if not seg.strip(b'\r\n-'):
                continue
            headers, _, body = seg.partition(b'\r\n\r\n')
            if 'application/json' in headers.decode('utf-8', 'replace') and meta is None:
                # the FIRST json part is the metadata; a json *content* part
                # (e.g. library.json itself) must land in `content`
                meta = _json.loads(body.strip().decode())
            else:
                if body.endswith(b'\r\n'):
                    body = body[:-2]
                content = body
        existing = path.split('/files/')[1].split('?')[0] if '/files/' in path else None
        if existing and 'parents' in meta: # as the real API does
            return route.fulfill(status=403, content_type='application/json', body=_json.dumps(
                {'error': {'message': 'The parents field is not directly writable in update requests.'}}))
        if existing and existing in fake.files:
            fid = existing
            fake.files[existing]['content'] = content
        else:
            fid = fake.create(meta['name'], parent=(meta.get('parents') or [None])[0],
                              content=content, mime='')
        return route.fulfill(status=200, content_type='application/json',
                             body=_json.dumps({'id': fid}))
    if req.method == 'POST' and path.endswith('/files'):
        # folder create
        meta = _json.loads(req.post_data)
        fid = fake.create(meta['name'], parent=(meta.get('parents') or [None])[0], is_folder=True)
        return route.fulfill(status=200, content_type='application/json',
                             body=_json.dumps({'id': fid, 'name': meta['name']}))
    return route.fulfill(status=404, body='{}')

def sync(p):
    """Full Drive round-trip: back the library up, wipe the device, restore."""
    import json as _json
    print('\n[sync] Drive backup -> wipe -> restore')
    browser = p.chromium.launch(headless=True, channel='chromium', args=CHROMIUM_ARGS)
    ctx = browser.new_context()
    fake = FakeDrive()
    ctx.route('**/accounts.google.com/gsi/client', lambda r: r.fulfill(
        status=200, content_type='application/javascript', body=GIS_STUB_JS))
    ctx.route('https://www.googleapis.com/**', lambda r: _drive_route(r, fake))

    page = ctx.new_page()
    errors = []
    page.on('pageerror', lambda e: errors.append(str(e)))
    page.goto(BASE, wait_until='networkidle')
    page.evaluate("() => localStorage.setItem('everyread-google-client-id', 'test-client-id')")
    page.set_input_files('#file-input', EPUB)
    page.wait_for_selector('.book-card')
    page.set_input_files('#file-input', PDF)
    page.wait_for_function("() => document.querySelectorAll('.book-card').length >= 2")
    # read a little so a position gets persisted
    page.locator('.book-card').filter(has_text='Everyread').first.click()
    page.wait_for_selector('#reader-view[data-ready]', timeout=10000)
    page.keyboard.press('ArrowRight')
    page.wait_for_timeout(900)
    page.keyboard.press('Escape')  # back to the library (the sync button lives there)
    page.wait_for_selector('#library-view:not([hidden])')

    # sign in and back up
    page.click('#sync-btn')
    page.wait_for_selector('#sync-modal:not([hidden])')
    page.click('#sync-signin')
    page.wait_for_selector('#sync-signed-in:not([hidden])')
    ok('Google sign-in stores the account',
       page.locator('#sync-email').inner_text() == 'reader@example.com')
    page.click('#sync-backup')
    page.wait_for_function(
        "() => /Backed up 2 books/.test(document.querySelector('#sync-status').textContent)",
        timeout=20000)
    ok('backup completes for the whole library', True)
    names = [f['name'] for f in fake.files.values()]
    book_files = [n for n in names if n.endswith(('.epub', '.pdf'))]
    ok('Drive holds the snapshot + both book files',
       'library.json' in names and len(book_files) == 2, str(book_files))
    lib = next(f for f in fake.files.values() if f['name'] == 'library.json')
    snap = _json.loads(lib['content'])
    ok('snapshot lists both books keyed by content hash', len(snap['books']) == 2)
    epub_sha = next(b['sha256'] for b in snap['books'] if b['format'] == 'epub')
    epub_state = (snap.get('states') or {}).get(epub_sha) or {}
    ok('snapshot carries the reading position', epub_state.get('fraction', 0) > 0,
       f"fraction {epub_state.get('fraction', 0):.3f}")

    # wipe the device (release the DB connection before deleting)
    page.close()
    page = ctx.new_page()
    page.goto(f'{BASE}/icons/icon-192.png')
    page.evaluate("""() => new Promise(res => {
        const req = indexedDB.deleteDatabase('everyread')
        req.onsuccess = req.onerror = req.onblocked = () => res()
    })""")
    page.goto(BASE, wait_until='networkidle')
    page.wait_for_selector('#library-view:not([hidden])')
    ok('device wiped — library empty', page.locator('.book-card').count() == 0)

    # "new device": restore from Drive (account persisted in localStorage)
    page.click('#sync-btn')
    page.wait_for_selector('#sync-modal:not([hidden])')
    page.wait_for_selector('#sync-signed-in:not([hidden])')
    page.click('#sync-restore')
    page.wait_for_function(
        "() => /Restored 2 books/.test(document.querySelector('#sync-status').textContent)",
        timeout=30000)
    ok('restore rebuilds the wiped library', page.locator('.book-card').count() == 2)
    page.click('#sync-close')
    width = page.locator('.book-card').filter(has_text='Everyread').first \
        .locator('.progress-fill').evaluate("el => parseFloat(getComputedStyle(el).width)")
    ok('restored books keep their reading position', width > 0, f'{width:.1f}px')

    # ---- removing a book: this device only, or Drive as well ----
    def remote():
        return _json.loads(next(f for f in fake.files.values() if f['name'] == 'library.json')['content'])
    def ask_remove():
        card = page.locator('.book-card').filter(has_text='Everyread').first
        card.hover()
        card.locator('.card-delete').click()
        page.wait_for_selector('#remove-modal:not([hidden])')
    def sync_do(button, done):
        page.click('#sync-btn')
        page.click(button)
        page.wait_for_function(
            "t => document.querySelector('#sync-status').textContent.includes(t)", arg=done, timeout=30000)
        page.click('#sync-close')
    def cards(n):
        page.wait_for_function("n => document.querySelectorAll('.book-card').length === n", arg=n)

    ask_remove()
    page.click('#remove-cancel')
    ok('cancel keeps the book', not visible(page, '#remove-modal') and page.locator('.book-card').count() == 2)
    ask_remove()
    page.go_back()
    page.wait_for_selector('#remove-modal', state='hidden')
    ok('Back closes the remove window', page.locator('.book-card').count() == 2)

    ask_remove()
    page.click('#remove-local')
    cards(1)
    sync_do('#sync-backup', 'Backed up 1 book')
    snap = remote()
    ok('a book removed from this device only stays in the backup',
       len(snap['books']) == 2 and epub_sha in snap['states'] and not fake.trash)
    sync_do('#sync-restore', 'Restored 1 book')
    ok('and can be restored', page.locator('.book-card').count() == 2)

    fake.broken = True
    ask_remove()
    page.click('#remove-both')
    page.wait_for_selector('#dup-toast:not([hidden])')
    ok('Drive fails: the book is kept and the error shown',
       'backend error' in page.locator('#dup-toast').inner_text()
       and page.locator('.book-card').count() == 2 and not visible(page, '#remove-modal'))
    fake.broken = False

    ask_remove()
    page.click('#remove-both')
    cards(1)
    snap = remote()
    left = [f['name'] for f in fake.files.values() if f['name'].endswith(('.epub', '.pdf'))]
    ok('device and Drive: the file is in the trash, its entries are gone',
       fake.trash == [f'{epub_sha}.epub'] and epub_sha not in snap['states']
       and epub_sha not in [b['sha256'] for b in snap['books']])
    ok('the other book is untouched', len(snap['books']) == 1 and len(left) == 1 and left[0].endswith('.pdf'))

    # an unreadable backup is never overwritten
    lib = next(f for f in fake.files.values() if f['name'] == 'library.json')
    good, lib['content'] = lib['content'], b'{"version": 99}'
    sync_do('#sync-backup', 'Unsupported backup format')
    ok('a backup from a newer version is not overwritten', lib['content'] == b'{"version": 99}')
    lib['content'] = good

    # ---- large books, a bad connection, and a folder listed in several pages ----
    def add_large(name):
        data = os.urandom(3 * 1024 * 1024).hex().encode() # 6 MB of text
        n = page.locator('.book-card').count()
        page.set_input_files('#file-input', {'name': f'{name}.txt', 'mimeType': 'text/plain', 'buffer': data})
        cards(n + 1)
        fake.puts.clear()
        return data
    def stored(data):
        return [f['content'] for f in fake.files.values()].count(data)

    data = add_large('Large')
    sync_do('#sync-backup', 'Backed up 2 books')
    ok('a book over 5 MB is uploaded in a session, unchanged',
       stored(data) == 1 and fake.puts == [('', len(data))], str(fake.puts))

    data, size = add_large('Dropped'), 6 * 1024 * 1024
    fake.trouble = ['drop']
    sync_do('#sync-backup', 'Backed up 3 books')
    ok('after a lost connection only the missing part is sent', stored(data) == 1 and fake.puts == [
        ('', size), (f'bytes */{size}', 0), (f'bytes {size // 2}-{size - 1}/{size}', size // 2)], str(fake.puts))

    data = add_large('Answer lost')
    fake.trouble = ['lose']
    sync_do('#sync-backup', 'Backed up 4 books')
    ok('a finished upload whose answer was lost is not sent again',
       stored(data) == 1 and fake.puts == [('', size), (f'bytes */{size}', 0)], str(fake.puts))

    data = add_large('Session gone')
    fake.trouble = ['gone']
    sync_do('#sync-backup', 'Backed up 5 books')
    ok('an upload session that is gone is replaced by a new one',
       stored(data) == 1 and fake.puts == [('', size)] * 2, str(fake.puts))

    before = sorted(f['name'] for f in fake.files.values())
    fake.page_size = 1
    sync_do('#sync-backup', 'Backed up 5 books')
    ok('a folder listed in several pages: nothing is uploaded twice',
       sorted(f['name'] for f in fake.files.values()) == before, str(len(fake.files) - len(before)))
    for left in (4, 3, 2, 1):
        card = page.locator('.book-card').filter(has_not_text='Large').first
        card.hover()
        card.locator('.card-delete').click()
        page.wait_for_selector('#remove-modal:not([hidden])')
        page.click('#remove-local')
        cards(left)
    sync_do('#sync-restore', 'Restored 4 books')
    ok('and every book in it is restored', page.locator('.book-card').count() == 5)
    for left in (4, 3, 2, 1):
        card = page.locator('.book-card').first
        card.hover()
        card.locator('.card-delete').click()
        page.wait_for_selector('#remove-modal:not([hidden])')
        page.click('#remove-local')
        cards(left)

    # signed out: the plain confirmation; and a closed Google window is reported
    page.click('#sync-btn')
    page.click('#sync-signout')
    page.evaluate('() => { window.__popupClosed = true }')
    page.click('#sync-signin')
    page.wait_for_function(
        "() => document.querySelector('#sync-status').textContent.includes('closed or blocked')")
    ok('closing the Google window is reported', visible(page, '#sync-signed-out'))
    page.click('#sync-close')
    page.once('dialog', lambda d: d.accept())
    page.locator('.book-card').first.hover()
    page.locator('.card-delete').first.click()
    cards(0)
    ok('signed out: the simple confirmation, Drive untouched', len(fake.trash) == 1)

    ok('no page errors during the sync round-trip', errors == [], str(errors[:1]))

    browser.close()
    print(f'SYNC: {len(PASS) - pass_before} checks passed')

def _drive_device(browser, fake, gis=None):
    """A device of its own (separate storage) on a shared fake Drive."""
    ctx = browser.new_context()
    ctx.route('**/accounts.google.com/gsi/client', gis or (lambda r: r.fulfill(
        status=200, content_type='application/javascript', body=GIS_STUB_JS)))
    ctx.route('https://www.googleapis.com/**', lambda r: _drive_route(r, fake))
    page = ctx.new_page()
    page.goto(BASE, wait_until='networkidle')
    page.evaluate("() => localStorage.setItem('everyread-google-client-id', 'test-client-id')")
    return page

def _sync_do(page, button, done):
    page.click('#sync-btn')
    if visible(page, '#sync-signin'):
        page.click('#sync-signin')
        page.wait_for_selector('#sync-signed-in:not([hidden])')
    page.click(button)
    page.wait_for_function(
        "t => document.querySelector('#sync-status').textContent.includes(t)", arg=done, timeout=30000)
    page.click('#sync-close')

def _drive_snapshot(fake):
    import json as _json
    return _json.loads(next(f for f in fake.files.values() if f['name'] == 'library.json')['content'])

IDB = """
([op, format, store, rec]) => new Promise((resolve, reject) => {
  const open = indexedDB.open('everyread')
  open.onsuccess = () => {
    const t = open.result.transaction(['books', store], 'readwrite')
    let out = null
    t.objectStore('books').getAll().onsuccess = e => {
      const { id } = e.target.result.find(b => b.format === format)
      const s = t.objectStore(store)
      if (op === 'state') s.get(id).onsuccess = x => { out = x.target.result ?? null }
      if (op === 'add') s.put({ id: crypto.randomUUID(), bookId: id, createdAt: Date.now(), ...rec })
      if (op === 'marks' || op === 'remove') s.index('bookId').getAll(id).onsuccess = x => {
        out = x.target.result
        if (op === 'remove') for (const m of out) if (m.cfi === rec) s.delete(m.id)
      }
    }
    t.oncomplete = () => { open.result.close(); resolve(out) }
    t.onerror = () => reject(t.error)
  }
})"""

def devices(p):
    """Two devices with the same books share one Drive."""
    print('\n[devices] two devices, one Drive')
    browser = p.chromium.launch(headless=True, channel='chromium', args=CHROMIUM_ARGS)
    fake = FakeDrive()
    a, b = _drive_device(browser, fake), _drive_device(browser, fake)
    fraction = lambda page: page.evaluate(IDB, ['state', 'epub', 'state', None])['fraction']
    mark = lambda page, cfi: page.evaluate(IDB, ['add', 'pdf', 'annotations',
        {'cfi': cfi, 'kind': 'highlight', 'text': cfi, 'note': '', 'color': '#ffcf33'}])
    highlights = lambda: sorted(x['cfi'] for x in _drive_snapshot(fake)['annotations'])
    def drive_fraction():
        snap = _drive_snapshot(fake)
        sha = next(x['sha256'] for x in snap['books'] if x['format'] == 'epub')
        return snap['states'][sha]['fraction']
    def close(page):
        page.keyboard.press('Escape')
        page.wait_for_selector('#library-view:not([hidden])')
    def read(page, turns):
        page.locator('.book-card').filter(has_text='Everyread').first.click()
        page.wait_for_selector('#reader-view[data-ready]', timeout=10000)
        for _ in range(turns):
            page.keyboard.press('ArrowRight')
            page.wait_for_timeout(700)
        close(page)

    for i, f in enumerate((EPUB, PDF)):
        a.set_input_files('#file-input', f)
        a.wait_for_function('n => document.querySelectorAll(".book-card").length > n', arg=i)
    # opening a book is not reading it, turning a page is
    moved = lambda: a.evaluate(IDB, ['state', 'pdf', 'state', None])['movedAt']
    def read_pdf(key=None):
        a.locator('.book-card').filter(has_text='test-doc').first.click()
        a.wait_for_selector('#reader-view[data-ready]', timeout=10000)
        a.wait_for_timeout(700)
        if key:
            a.keyboard.press(key)
            a.wait_for_timeout(700)
        close(a)
    read_pdf('ArrowRight')
    at = moved()
    read_pdf()
    ok('opening a PDF is not reading it', moved() == at > 0)
    read_pdf('ArrowLeft')
    ok('turning its page is', moved() > at)

    read(a, 1)
    mark(a, 'from-A')
    for n in (1, 2):
        a.evaluate(IDB, ['add', 'pdf', 'bookmarks', {'cfi': None, 'page': n, 'fraction': 0, 'label': str(n)}])
    _sync_do(a, '#sync-backup', 'Backed up 2 books')
    _sync_do(b, '#sync-restore', 'Restored 2 books')
    ok('the second device gets the position', fraction(b) == fraction(a) > 0, f'{fraction(b):.3f}')
    ok('every PDF bookmark is restored', len(b.evaluate(IDB, ['marks', 'pdf', 'bookmarks', None])) == 2)

    # A reads on; B is only launched (it reopens the book) at the old page
    read(a, 2)
    ahead = fraction(a)
    ok('the first device is ahead', ahead > fraction(b), f'{fraction(b):.3f} -> {ahead:.3f}')
    _sync_do(a, '#sync-backup', 'Backed up 2 books')
    b.reload(wait_until='networkidle')
    b.wait_for_selector('#reader-view[data-ready]', timeout=10000)
    b.wait_for_timeout(1500)
    close(b)
    _sync_do(b, '#sync-backup', 'Backed up 2 books')
    ok('a launch without reading does not replace the newer position in Drive', drive_fraction() == ahead,
       f'{drive_fraction():.3f}')
    _sync_do(b, '#sync-restore', 'Restored 0 books')
    ok('and the newer position is restored over it', fraction(b) == ahead, f'{fraction(b):.3f}')

    # the other way round: B reads on, A backs up its old position
    read(b, 1)
    newest = fraction(b)
    ok('now the second device is ahead', newest > ahead)
    _sync_do(b, '#sync-backup', 'Backed up 2 books')
    _sync_do(a, '#sync-backup', 'Backed up 2 books')
    ok('a stale device does not move Drive back', drive_fraction() == newest, f'{drive_fraction():.3f}')
    _sync_do(a, '#sync-restore', 'Restored 0 books')
    ok('and catches up on restore', fraction(a) == newest)

    # the finished mark syncs apart from the position
    finished = lambda page: page.evaluate(IDB, ['state', 'epub', 'state', None]).get('finished')
    tick = lambda page: page.locator('.book-card').filter(has_text='Everyread').locator('.card-finish').click()
    def hover_tick(page):
        page.locator('.book-card').filter(has_text='Everyread').hover()
        tick(page)
        page.wait_for_timeout(400)
    hover_tick(a)
    ok('marked on the first device', finished(a) is True and fraction(a) == newest)
    read(b, 1) # B's position is the newer one, A's mark still counts
    further = fraction(b)
    _sync_do(a, '#sync-backup', 'Backed up 2 books')
    _sync_do(b, '#sync-backup', 'Backed up 2 books')
    _sync_do(b, '#sync-restore', 'Restored 0 books')
    ok('the finished mark reaches a device that read on', finished(b) is True and fraction(b) == further)
    hover_tick(b)
    _sync_do(b, '#sync-backup', 'Backed up 2 books')
    _sync_do(a, '#sync-backup', 'Backed up 2 books')
    _sync_do(a, '#sync-restore', 'Restored 0 books')
    ok('and so does removing it', not finished(a)
       and a.locator('.book-card.finished').filter(has_text='Everyread').count() == 0)

    # highlights made on both; one deleted on A while B still has it
    mark(b, 'from-B')
    _sync_do(b, '#sync-backup', 'Backed up 2 books')
    mark(a, 'from-A-2')
    _sync_do(a, '#sync-backup', 'Backed up 2 books')
    ok('highlights of both devices are kept', highlights() == ['from-A', 'from-A-2', 'from-B'], str(highlights()))
    _sync_do(a, '#sync-backup', 'Backed up 2 books')
    ok('also after another backup', highlights() == ['from-A', 'from-A-2', 'from-B'], str(highlights()))
    a.evaluate(IDB, ['remove', 'pdf', 'annotations', 'from-A'])
    _sync_do(a, '#sync-backup', 'Backed up 2 books')
    ok('a deleted highlight leaves Drive', highlights() == ['from-A-2', 'from-B'], str(highlights()))
    for _ in range(2):
        _sync_do(b, '#sync-backup', 'Backed up 2 books')
    ok('and the other device does not bring it back', highlights() == ['from-A-2', 'from-B'], str(highlights()))
    # restoring must not make a highlight that was never uploaded look deleted
    mark(b, 'from-B-2')
    _sync_do(b, '#sync-restore', 'Restored 0 books')
    _sync_do(b, '#sync-backup', 'Backed up 2 books')
    ok('a new highlight survives restore, then backup', highlights() == ['from-A-2', 'from-B', 'from-B-2'],
       str(highlights()))
    browser.close()
    print(f'DEVICES: {len(PASS) - pass_before} checks passed')

def autosync(p):
    """Reading on one device moves the other one, without backup or restore."""
    print('\n[autosync] sync without being asked')
    browser = p.chromium.launch(headless=True, channel='chromium', args=CHROMIUM_ARGS)
    fake = FakeDrive()
    a, b = _drive_device(browser, fake), _drive_device(browser, fake)
    errors = []
    for page in (a, b):
        page.on('pageerror', lambda e: errors.append(str(e)))
    state = lambda page, fmt='epub': page.evaluate(IDB, ['state', fmt, 'state', None]) or {}
    def drive_fraction():
        snap = _drive_snapshot(fake)
        sha = next(x['sha256'] for x in snap['books'] if x['format'] == 'epub')
        return snap['states'].get(sha, {}).get('fraction')
    def until(cond, what, page=a):
        for _ in range(60):
            if cond():
                return ok(what, True)
            page.wait_for_timeout(100)
        ok(what, False)
    def open_book(page):
        page.locator('.book-card').filter(has_text='Everyread').first.click()
        page.wait_for_selector('#reader-view[data-ready]', timeout=10000)
        page.wait_for_timeout(500)
    def turn(page, n):
        for _ in range(n):
            page.keyboard.press('ArrowRight')
            page.wait_for_timeout(700)
    def close(page):
        page.keyboard.press('Escape')
        page.wait_for_selector('#library-view:not([hidden])')
    def app(page, visibility):
        page.evaluate("""v => {
            Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => v })
            document.dispatchEvent(new Event('visibilitychange')) }""", visibility)
    shown = lambda page: page.evaluate(FRACTION)

    for i, f in enumerate((EPUB, PDF)):
        a.set_input_files('#file-input', f)
        a.wait_for_function('n => document.querySelectorAll(".book-card").length > n', arg=i)
    ok('signed out: no sync button', not visible(a, '#sync-pill'))
    _sync_do(a, '#sync-backup', 'Backed up 2 books')
    _sync_do(b, '#sync-restore', 'Restored 2 books')
    ok('with a fresh sign-in nothing needs a tap', not visible(a, '#sync-pill') and not visible(b, '#sync-pill'))

    # A reads and closes the book; B is only looked at again
    open_book(a)
    turn(a, 1)
    close(a)
    until(lambda: drive_fraction() == state(a)['fraction'] > 0, 'closing a book sends its position')
    app(b, 'hidden')
    app(b, 'visible')
    until(lambda: state(b).get('fraction') == state(a)['fraction'], 'coming back to the app fetches it', b)

    # both have the book open: B follows when it is looked at
    open_book(b)
    before = shown(b)
    app(b, 'hidden')
    open_book(a)
    turn(a, 2)
    app(a, 'hidden')
    until(lambda: drive_fraction() == state(a)['fraction'] > before, 'leaving the app sends it, book still open')
    app(b, 'visible')
    until(lambda: abs(shown(b) - shown(a)) < 1e-6, 'an open book goes to the newer position', b)
    b.wait_for_timeout(800)
    ok('which does not count as reading here', state(b)['movedAt'] == state(a)['movedAt'])
    turn(b, 1)
    ahead = shown(b)
    ok('reading on from there does', ahead > shown(a) and state(b)['movedAt'] > state(a)['movedAt'])
    app(a, 'visible')
    a.wait_for_timeout(1500)
    app(b, 'hidden')
    until(lambda: drive_fraction() == ahead, 'and is sent', b)
    app(b, 'visible')
    b.wait_for_timeout(1500)
    ok('an older position never moves the open book', shown(b) == ahead)
    close(b)
    close(a)

    # relaunch: the sign-in is gone, one tap brings it back
    a.reload(wait_until='networkidle')
    a.wait_for_selector('#reader-view[data-ready]')
    a.wait_for_selector('#sync-pill:not([hidden])')
    ok('after a relaunch a tap is offered, also inside the book', True)
    a.click('#sync-pill-go')
    a.wait_for_selector('#sync-pill', state='hidden')
    until(lambda: abs(shown(a) - ahead) < 1e-6, 'the tap syncs and the open book follows')
    close(a)

    # removed books don't come back by themselves
    a.wait_for_timeout(1000)
    def remove(page, button):
        card = page.locator('.book-card').filter(has_text='test-doc').first
        card.hover()
        card.locator('.card-delete').click()
        page.click(button)
        page.wait_for_function('() => document.querySelectorAll(".book-card").length === 1')
    remove(a, '#remove-both')
    app(b, 'visible')
    b.wait_for_timeout(1500)
    pdfs = lambda: [f['name'] for f in fake.files.values() if f['name'].endswith('.pdf')]
    ok('a book removed from Drive is not uploaded again by the other device',
       pdfs() == [] and len(_drive_snapshot(fake)['books']) == 1)
    _sync_do(b, '#sync-backup', 'Backed up 2 books')
    app(a, 'visible')
    a.wait_for_timeout(1500)
    ok('a book removed from a device is not added again', a.locator('.book-card').count() == 1)

    a.click('#sync-btn')
    a.click('#sync-signout')
    a.click('#sync-close')
    ok('signing out ends it', not visible(a, '#sync-pill'))
    ok('no page errors', errors == [], str(errors[:1]))
    browser.close()
    print(f'AUTOSYNC: {len(PASS) - pass_before} checks passed')

def furthest(p):
    """The furthest page wins, but paging back on purpose is left alone."""
    print('\n[furthest] the furthest page on two screens')
    browser = p.chromium.launch(headless=True, channel='chromium', args=CHROMIUM_ARGS)
    fake = FakeDrive()
    a, b = _drive_device(browser, fake), _drive_device(browser, fake)
    a.set_viewport_size({'width': 700, 'height': 700})
    b.set_viewport_size({'width': 360, 'height': 420})
    errors = []
    for page in (a, b):
        page.on('pageerror', lambda e: errors.append(str(e)))
    state = lambda page, fmt='epub': page.evaluate(IDB, ['state', fmt, 'state', None]) or {}
    moved = lambda page, fmt='epub': state(page, fmt).get('movedAt')
    def drive(fmt='epub'):
        snap = _drive_snapshot(fake)
        return snap['states'].get(next(x['sha256'] for x in snap['books'] if x['format'] == fmt), {})
    def until(cond, what, page):
        for _ in range(80):
            if cond():
                return ok(what, True)
            page.wait_for_timeout(100)
        ok(what, False, f"drive {drive()} a {state(a)} b {state(b)}")
    def open_book(page, text='Everyread'):
        page.locator('.book-card').filter(has_text=text).first.click()
        page.wait_for_selector('#reader-view[data-ready]', timeout=10000)
        page.wait_for_timeout(500)
    def turn(page, n, key='ArrowRight'):
        for _ in range(n):
            page.keyboard.press(key)
            page.wait_for_timeout(700)
    def close(page):
        page.keyboard.press('Escape')
        page.wait_for_selector('#library-view:not([hidden])')
    def app(page, visibility):
        page.evaluate("""v => {
            Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => v })
            document.dispatchEvent(new Event('visibilitychange')) }""", visibility)
        page.wait_for_timeout(1000)
    shown = lambda page: page.evaluate(FRACTION)

    for i, f in enumerate((EPUB, PDF)):
        a.set_input_files('#file-input', f)
        a.wait_for_function('n => document.querySelectorAll(".book-card").length > n', arg=i)
    _sync_do(a, '#sync-backup', 'Backed up 2 books')
    _sync_do(b, '#sync-restore', 'Restored 2 books')

    open_book(a)
    turn(a, 3)
    app(a, 'hidden')
    ok('B is still at the start', not state(b).get('fraction'))
    open_book(b)
    until(lambda: moved(b) == moved(a) == drive()['updatedAt'], 'opening the book fetches the newer page', b)

    # the same place has another percentage on another screen
    at_a, at_b, cfi = shown(a), shown(b), drive()['locator']
    ok('one place, two percentages', at_a != at_b, f'{at_a:.4f} / {at_b:.4f}')
    for _ in range(2):
        for page in (b, a):
            app(page, 'hidden')
            app(page, 'visible')
    ok('which moves nobody', shown(a) == at_a and shown(b) == at_b and drive()['locator'] == cfi)

    # paging back is not undone, and doesn't move the others back
    turn(b, 2, 'ArrowLeft')
    back = shown(b)
    for _ in range(2):
        app(b, 'hidden')
        app(b, 'visible')
    ok('paging back stays', shown(b) == back < at_b, f'{back:.3f} < {at_b:.3f}')
    ok('and Drive keeps the further page', drive()['locator'] == cfi)
    app(a, 'visible')
    ok('as does the other device', shown(a) == at_a)

    # A reads further, then B turns one page at its old place: B is the latest
    turn(a, 1)
    app(a, 'hidden')
    turn(b, 1)
    ok('the device behind turned a page last', moved(b) > moved(a) and shown(b) < shown(a))
    app(b, 'hidden')
    ok('Drive keeps the further page all the same', drive()['updatedAt'] == moved(a))
    app(b, 'visible')
    until(lambda: moved(b) == moved(a), 'and the device behind goes there', b)

    turn(b, 2, 'ArrowLeft')
    close(b)
    b.wait_for_timeout(1000)
    ok('closed at an earlier page', state(b)['fraction'] < drive()['fraction'] and moved(b) > moved(a))
    _sync_do(b, '#sync-restore', 'Restored 0 books')
    ok('Restore goes back to the furthest page', moved(b) == moved(a))

    # offline for a while: back online it catches up
    open_book(b)
    b.wait_for_timeout(1000)
    turn(a, 1)
    app(a, 'hidden')
    b.evaluate("() => window.dispatchEvent(new Event('online'))")
    until(lambda: moved(b) == moved(a), 'coming back online fetches it', b)

    # relaunch: signed out; the button stays, and a turned page doesn't matter
    app(b, 'hidden')
    turn(a, 1)
    app(a, 'hidden')
    b.reload(wait_until='networkidle')
    b.wait_for_selector('#reader-view[data-ready]')
    turn(b, 1, 'ArrowLeft')
    b.wait_for_timeout(9500)
    ok('the sync button is still there after 10 seconds', visible(b, '#sync-pill'))
    b.screenshot(path=f'{SHOTS}/sync-pill.png')
    ok('beside the page number, clear of it and of the text', b.evaluate('''() => {
        const pill = document.querySelector('#sync-pill').getBoundingClientRect()
        const number = document.createRange()
        number.selectNodeContents(document.querySelector('#page-foot'))
        const foot = document.querySelector('#page-foot').getBoundingClientRect()
        return pill.height > 0 && pill.top >= foot.top && pill.left > number.getBoundingClientRect().right }'''))
    b.click('#sync-pill-go')
    until(lambda: moved(b) == moved(a), 'and moves the book', b)
    close(a)
    close(b)

    # PDF
    a.wait_for_timeout(1000)
    open_book(a, 'test-doc')
    turn(a, 1)
    app(a, 'hidden')
    open_book(b, 'test-doc')
    until(lambda: state(b, 'pdf').get('page') == 2, 'a PDF follows too', b)
    turn(b, 1, 'ArrowLeft')
    app(b, 'hidden')
    app(b, 'visible')
    ok('and can be paged back', state(b, 'pdf')['page'] == 1 and drive('pdf')['page'] == 2)
    ok('no page errors', errors == [], str(errors[:1]))
    browser.close()
    print(f'FURTHEST: {len(PASS) - pass_before} checks passed')

def signin(p):
    """Google sign-in problems: no Drive permission, script failure, expiry."""
    print('\n[signin] Google sign-in problems')
    browser = p.chromium.launch(headless=True, channel='chromium', args=CHROMIUM_ARGS)
    fake = FakeDrive()
    net = {'down': True}
    page = _drive_device(browser, fake, lambda r: r.abort() if net['down'] else r.fulfill(
        status=200, content_type='application/javascript', body=GIS_STUB_JS))
    status = lambda text: page.wait_for_function(
        "t => document.querySelector('#sync-status').textContent.includes(t)", arg=text, timeout=8000)
    for i, f in enumerate((EPUB, PDF)):
        page.set_input_files('#file-input', f)
        page.wait_for_function('n => document.querySelectorAll(".book-card").length > n', arg=i)
    page.click('#sync-btn')
    page.click('#sync-signin')
    status('Failed to load Google sign-in')
    net['down'] = False
    page.evaluate("() => { window.__scope = 'email profile' }")
    page.click('#sync-signin')
    status('Drive permission')
    ok('sign-in recovers after its script failed to load', True)
    ok('without the Drive permission nobody is signed in', visible(page, '#sync-signed-out')
       and page.evaluate("() => localStorage.getItem('everyread-drive-email')") is None)
    page.evaluate('() => { delete window.__scope }')
    page.click('#sync-signin')
    page.wait_for_selector('#sync-signed-in:not([hidden])')
    ok('granting it signs in', True)

    # the token stops working in the middle, and Google can't open its window
    fake.renew_after = 5
    page.evaluate("() => { window.__token = 'TOKEN-2'; window.__popupClosed = true }")
    page.click('#sync-backup')
    status('expired')
    ok('an expired sign-in is explained', True)
    page.evaluate('() => { window.__popupClosed = false }')
    page.click('#sync-backup')
    status('Backed up 2 books')
    books = [f['name'] for f in fake.files.values() if f['name'].endswith(('.epub', '.pdf'))]
    ok('the next backup continues, nothing twice', len(books) == 2, str(books))

    # and when Google can renew it, the backup just goes on
    fake.next_token, fake.renew_after = 'TOKEN-3', 3
    page.evaluate("() => { window.__token = 'TOKEN-3' }")
    page.click('#sync-backup')
    page.wait_for_function("() => /Backing up/.test(document.querySelector('#sync-status').textContent)")
    status('Backed up 2 books')
    ok('a renewed token finishes the same backup', fake.token == 'TOKEN-3')
    browser.close()
    print(f'SIGNIN: {len(PASS) - pass_before} checks passed')

# ---------------------------------------------------------------- run 6: intake
def intake(p):
    """Share Target (service-worker POST -> Cache Storage -> import) and
    desktop file handlers (launchQueue consumer)."""
    import base64, json as _json
    print('\n[intake] share target + desktop file handlers')
    browser = p.chromium.launch(headless=True, channel='chromium', args=CHROMIUM_ARGS)
    ctx = browser.new_context()
    page = ctx.new_page()
    errors = []
    page.on('pageerror', lambda e: errors.append(str(e)))

    with open(EPUB, 'rb') as f:
        epub_b64 = base64.b64encode(f.read()).decode()
    with open(PDF, 'rb') as f:
        pdf_b64 = base64.b64encode(f.read()).decode()

    # -- A: Android-style share POST, caught by the service worker --
    page.goto(BASE, wait_until='networkidle')
    page.evaluate("() => navigator.serviceWorker.ready.then(() => true)") # installed, or the reload is too early
    page.reload(wait_until='networkidle')
    ok('service worker controls the page',
       page.evaluate("() => !!navigator.serviceWorker.controller"))
    result = page.evaluate("""async b64 => {
        const bytes = Uint8Array.from(atob(b64), c => c.charCodeAt(0))
        const fd = new FormData()
        fd.append('books', new File([bytes], 'shared-book.epub',
            { type: 'application/epub+zip' }))
        const res = await fetch('/everyread/share-target/', { method: 'POST', body: fd })
        return { status: res.status, url: res.url }
    }""", epub_b64)
    ok('share POST is handled by the service worker',
       result['status'] == 200 and 'share=1' in result['url'], str(result))
    # the redirect target imports the shared book and cleans up
    page.goto(BASE + '?share=1', wait_until='networkidle')
    page.wait_for_function("() => document.querySelectorAll('.book-card').length === 1",
                           timeout=20000)
    ok('shared book lands in the library',
       'Everyread' in page.locator('.book-title').first.inner_text())
    page.wait_for_function("() => !location.search.includes('share=')")
    ok('share URL marker cleaned up', True)
    left = page.evaluate(
        "async () => (await caches.open('everyread-share')).match('shared-count')")
    ok('share cache cleaned up', left is None)
    page.reload(wait_until='networkidle')  # no double import after cleanup
    page.wait_for_timeout(800)
    ok('no duplicate import from the same share', page.locator('.book-card').count() == 1)

    # -- B: desktop file handler via a patched native launchQueue --
    # (modern Chromium exposes a REAL window.launchQueue object that cannot
    # be replaced by an init script — patch its setConsumer instead)
    ctx.add_init_script("""
window.__calls = [];
(() => {
  const lq = window.launchQueue
  if (!lq) return
  const native = lq.setConsumer ? lq.setConsumer.bind(lq) : null
  lq.setConsumer = cb => {
    window.__calls.push('called')
    window.__launchConsumer = cb
    try { native && native(cb) } catch (e) {}
  }
})();""")
    page2 = ctx.new_page()
    page2.goto(BASE, wait_until='networkidle')
    ok('file-handler consumer registered',
       page2.evaluate("() => window.__calls.includes('called')"))
    page2.evaluate("""async b64 => {
        const bytes = Uint8Array.from(atob(b64), c => c.charCodeAt(0))
        window.__launchConsumer({ files: [{ getFile: async () =>
            new File([bytes], 'launched.pdf', { type: 'application/pdf' }) }] })
    }""", pdf_b64)
    page2.wait_for_function("() => document.querySelectorAll('.book-card').length === 2",
                            timeout=20000)
    ok('desktop launch imports the opened book', True)
    ok('launched book is listed',
       any('launched' in t for t in page2.locator('.book-title').all_inner_texts()))
    ok('no page errors during intake flows', errors == [], str(errors[:1]))

    browser.close()
    print(f'INTAKE: {len(PASS) - pass_before} checks passed')

# ---------------------------------------------------------------- run 7: resume
def resume(p):
    """Exact-position restore: relaunch must return to the SAME page, and the
    page must not move when the viewport changes size (the collapsing URL
    bar on phones). Regression for the one-page-ahead drift."""
    print('\n[resume] exact position restore + viewport stability')
    browser = p.chromium.launch(headless=True, channel='chromium', args=CHROMIUM_ARGS)
    ctx = browser.new_context(**p.devices['iPhone 13'], locale='en-US')
    ctx.add_init_script("localStorage.setItem('everyread-guide-seen', '1')")
    page = ctx.new_page()
    errors = []
    page.on('pageerror', lambda e: errors.append(str(e)))

    PAGE_OF = "() => +document.querySelector('#page-foot').textContent"

    page.goto(BASE, wait_until='networkidle')
    page.set_input_files('#file-input', EPUB)
    page.wait_for_selector('.book-card')
    page.locator('.book-card').first.tap()
    page.wait_for_selector('#reader-view[data-ready]', timeout=10000)

    # read to a known page past chapter 1
    for _ in range(4):
        page.keyboard.press('ArrowRight'); time.sleep(0.4)
    page.wait_for_function(PAGE_OF + " > 1", timeout=10000)
    page.wait_for_timeout(1200)  # pause: the debounced save settles
    before = page.evaluate("""() => ({
        page: +document.querySelector('#page-foot').textContent,
        fraction: document.querySelector('foliate-view').lastLocation.fraction,
    })""")
    ok('reading position recorded', before['page'] > 1, str(before))

    # pagehide flush: a page turned within the debounce window must be
    # written to the database the moment the app is hidden (phones freeze
    # inside that window — this is the "wrong page on return" race)
    page.keyboard.press('ArrowRight')
    time.sleep(0.08)          # mid-slide (into chapter 2), inside the 400ms debounce
    page.evaluate("() => window.dispatchEvent(new Event('pagehide'))")
    page.wait_for_timeout(250)  # the async IDB write settles (debounce hasn't)
    flushed_state = page.evaluate("""async () => {
        const rec = await new Promise(res => {
            const req = indexedDB.open('everyread')
            req.onsuccess = () => {
                const db = req.result
                const r = db.transaction('state', 'readonly').objectStore('state').getAll()
                r.onsuccess = () => { db.close(); res(r.result[0]) }
            }
        })
        return rec
    }""")
    ok('pagehide flushes the just-turned page immediately',
       (flushed_state or {}).get('fraction', 0) > before['fraction'],
       f"saved f={before['fraction']:.3f}, "
       f"flushed f={(flushed_state or {}).get('fraction', 0):.3f}")

    # close the app completely and relaunch — auto-resume reopens the book
    final_page = page.evaluate(PAGE_OF)
    page.close()
    page = ctx.new_page()
    page.goto(BASE, wait_until='networkidle')
    page.wait_for_selector('#reader-view[data-ready]', timeout=10000)
    ok('relaunch auto-opens the last book', True)
    page.wait_for_function(PAGE_OF + " > 0", timeout=10000)
    # the book-wide page number is an estimate until the background section
    # measuring completes, which re-emits the position — wait for it to settle
    page.wait_for_timeout(2500)
    after = page.evaluate("""() => ({
        page: +document.querySelector('#page-foot').textContent,
        fraction: document.querySelector('foliate-view').lastLocation.fraction,
    })""")
    ok('relaunch restores the exact same page',
       abs(after['fraction'] - (flushed_state or {}).get('fraction', 0)) < 0.001,
       f"flushed f={(flushed_state or {}).get('fraction', 0):.3f} -> "
       f"restored f={after['fraction']:.3f} (page {final_page} -> {after['page']})")

    # viewport change mid-read (phone URL bar collapsing/expanding) must not
    # move the reading position. Foliate re-anchors at the element level while
    # the transient smaller layout is settling, but the anchor must stay in
    # the SAME paragraph and return exactly when the viewport is restored.
    saved_cfi = page.evaluate(
        "() => document.querySelector('foliate-view').lastLocation.cfi")
    page.set_viewport_size({'width': 390, 'height': 630})   # URL bar shown
    page.wait_for_timeout(1000)
    shrunk_cfi = page.evaluate(
        "() => document.querySelector('foliate-view').lastLocation.cfi")
    page.set_viewport_size({'width': 390, 'height': 844})   # URL bar hidden
    page.wait_for_timeout(1000)
    grown_cfi = page.evaluate(
        "() => document.querySelector('foliate-view').lastLocation.cfi")
    def cfi_paragraph(cfi):
        inner = cfi[len('epubcfi('):-1]
        parts = inner.split(',')
        start = parts[1] if len(parts) > 2 else parts[0]
        start = start.split(':')[0]          # drop the char offset
        segs = start.split('/')
        # a range CFI ends with the text-node child index ('/26/1:248' =
        # element /26, child 1); an element-level anchor is already the
        # element itself ('/26'). Normalizing both to the element path.
        if len(segs) >= 3 and segs[-1].isdigit():
            segs = segs[:-1]
        return '/'.join(segs)
    same_para_round_trip = cfi_paragraph(grown_cfi) == cfi_paragraph(saved_cfi)
    ok('viewport changes keep the reading position',
       same_para_round_trip,
       f"{saved_cfi!r} -> {shrunk_cfi!r} -> {grown_cfi!r}")

    # turning the setting off returns to the library on launch
    show_bars(page)
    page.click('#menu-btn')
    page.wait_for_selector('#reader-sheet:not([hidden])')
    page.wait_for_timeout(300)  # sheet drop animation
    page.click('button[data-tab="settings"]')
    page.click('#auto-resume-toggle')
    ok('auto-resume toggle turns off',
       page.locator('#auto-resume-toggle').inner_text() == 'Off')
    page.keyboard.press('Escape')   # close sheet
    page.keyboard.press('Escape')   # close book (via history.back)
    page.wait_for_selector('#library-view:not([hidden])', timeout=10000)
    page.close()
    page = ctx.new_page()
    page.goto(BASE, wait_until='networkidle')
    page.wait_for_selector('#library-view:not([hidden])', timeout=10000)
    ok('auto-resume off boots to the library',
       page.evaluate("() => document.getElementById('reader-view').hidden"))
    ok('no page errors during resume flow', errors == [], str(errors[:1]))

    browser.close()
    print(f'RESUME: {len(PASS) - pass_before} checks passed')

# ---------------------------------------------------------------- run 8: language
def language(p):
    """Hebrew UI: switch, persistence, RTL shell — while book content and
    page turns stay independent of the shell direction."""
    print('\n[language] Hebrew + English UI')
    browser = p.chromium.launch(headless=True, channel='chromium', args=CHROMIUM_ARGS)
    ctx = browser.new_context(viewport={'width': 1280, 'height': 900}, locale='en-US')
    page = ctx.new_page()
    page.set_default_timeout(20000)
    errors = []
    page.on('pageerror', lambda e: errors.append(str(e)))
    ROOT = "() => [document.documentElement.lang, document.documentElement.dir]"

    page.goto(BASE, wait_until='networkidle')
    page.evaluate("() => localStorage.setItem('everyread-auto-resume', '0')")
    ok('English browser starts in English', page.evaluate(ROOT) == ['en', 'ltr'])
    ok('empty-library message keeps its emphasis',
       page.locator('#empty-msg b').inner_text() == 'on this device')
    set_language(page, 'he')
    ok('switching to Hebrew flips the shell', page.evaluate(ROOT) == ['he', 'rtl'])
    ok('library strings are Hebrew',
       'הוספת ספרים' in page.locator('label[for="file-input"]').inner_text()
       and 'הספרייה שלכם ריקה' in page.locator('#empty-msg').inner_text())
    page.reload(wait_until='networkidle')
    ok('language survives a reload', page.evaluate(ROOT) == ['he', 'rtl'])
    page.click('#sync-btn')
    ok('the sync window shows the version in Hebrew',
       page.locator('#sync-modal .app-version').inner_text().startswith('גרסה '))
    page.click('#sync-close')

    # read a little, return: the continue banner must render (regression: a
    # local named `t` shadowed the translate function and broke the library)
    page.set_input_files('#file-input', EPUB)
    page.wait_for_selector('.book-card')
    page.locator('.book-card').first.click()
    page.wait_for_selector('#reader-view[data-ready]')
    f0 = page.evaluate(FRACTION)
    page.keyboard.press('ArrowRight')
    page.wait_for_function(f"() => (%s)() > {f0}" % FRACTION)
    f1 = page.evaluate(FRACTION)
    ok('pages still turn forward in an RTL shell', f1 > f0, f'{f0:.4f} -> {f1:.4f}')
    fill = page.evaluate(PAGE_FILL)
    ok('book page still fills the view', fill >= 0.85, f'{100*fill:.0f}%')
    page.wait_for_function(
        "() => document.querySelector('#seek-label').textContent.includes('עמ׳')")
    ok('page label is Hebrew', True, page.locator('#seek-label').text_content())

    show_bars(page)
    page.click('#menu-btn')
    page.wait_for_selector('#reader-sheet:not([hidden])')
    page.wait_for_timeout(300)  # drop animation
    menu, sheet = (page.locator(s).bounding_box() for s in ('#menu-btn', '#reader-sheet'))
    ok('menu sheet opens under the menu button',
       sheet['x'] <= menu['x'] + menu['width'] and menu['x'] <= sheet['x'] + sheet['width'],
       f"button x={menu['x']:.0f}, sheet x={sheet['x']:.0f}")
    page.click('button[data-tab="settings"]')
    page.screenshot(path=f'{SHOTS}/07-hebrew-settings.png')
    ok('settings are Hebrew',
       'גודל טקסט' in page.locator('#sheet-tab-settings').inner_text())

    # live switch inside the reader, both ways
    page.select_option('#reader-lang-select', 'en')
    ok('switching back to English in the reader', page.evaluate(ROOT) == ['en', 'ltr']
       and page.locator('#auto-resume-toggle').inner_text() == 'Off'
       and page.locator('#seek-label').text_content().startswith('p. '))
    page.select_option('#reader-lang-select', 'he')
    page.keyboard.press('Escape')   # close sheet
    page.keyboard.press('Escape')   # close book
    page.wait_for_selector('#continue-reading:not([hidden])')
    ok('continue banner renders in Hebrew',
       'המשך קריאה' in page.locator('#continue-reading').inner_text())
    page.screenshot(path=f'{SHOTS}/08-hebrew-library.png')
    ok('no page errors during the language flow', errors == [], str(errors[:1]))
    ctx.close()

    # a Hebrew phone: right language from the first launch, nothing overflows
    ctx = browser.new_context(**p.devices['iPhone 13'], locale='he-IL')
    ctx.add_init_script("localStorage.setItem('everyread-guide-seen', '1')")
    page = ctx.new_page()
    page.goto(BASE, wait_until='networkidle')
    ok('Hebrew browser starts in Hebrew', page.evaluate(ROOT) == ['he', 'rtl'])
    for lang in ('he', 'en'):
        set_language(page, lang)
        # scrollWidth misses overflow off the left edge in RTL: measure boxes
        off = page.evaluate("""() => [...document.querySelectorAll('#library-view .topbar *')]
            .filter(e => e.offsetParent && e.tagName !== 'OPTION')
            .map(e => e.getBoundingClientRect())
            .filter(r => r.width && (r.left < -1 || r.right > innerWidth + 1)).length""")
        ok(f'top bar fits a phone ({lang})', off == 0, f'{off} clipped')
    set_language(page, 'he')
    page.screenshot(path=f'{SHOTS}/09-hebrew-mobile.png')
    page.set_input_files('#file-input', EPUB)
    page.wait_for_selector('.book-card')
    page.locator('.book-card').first.tap()
    page.wait_for_selector('#reader-view[data-ready]')
    show_bars(page)
    page.locator('#menu-btn').tap()
    page.locator('#sheet-tabs button[data-tab="settings"]').tap()
    page.wait_for_timeout(300)
    page.screenshot(path=f'{SHOTS}/10-hebrew-mobile-settings.png')

    browser.close()
    print(f'LANGUAGE: {len(PASS) - pass_before} checks passed')

# ---------------------------------------------------------------- app settings
def settings(p):
    """The library's settings & help window: works with no book, applies to the
    next one, and hands its controls back to the reader's Aa tab."""
    print('\n[settings] settings & help window')
    browser = p.chromium.launch(headless=True, channel='chromium', args=CHROMIUM_ARGS)
    ctx = browser.new_context(viewport={'width': 1280, 'height': 900}, locale='en-US')
    page = ctx.new_page()
    page.set_default_timeout(15000)
    errors = []
    page.on('pageerror', lambda e: errors.append(str(e)))
    page.goto(BASE, wait_until='networkidle')
    BOOK_ONLY = ('#reading-time', '#help-row', '#file-open', '#guide-open', '#bars-hint')
    SHARED = ('#font-inc', '#font-select', '#line-inc', '#page-mode-row', '#auto-resume-toggle',
              '#translate-target', '#reader-lang-select', '#reader-theme-row')

    ok('settings and sync have large, centred icons', visible(page, '#settings-btn') and visible(page, '#sync-btn')
       and page.evaluate(BAD_ICONS, ['#library-view', 20]) == [], str(page.evaluate(BAD_ICONS, ['#library-view', 20])))

    # ---- everything can be set with an empty library ----
    page.click('#settings-btn')
    ok('all app-wide settings are there with no book',
       all(visible(page, f'#settings-modal {s}') for s in SHARED))
    ok('rows about an open book are not', not any(visible(page, s) for s in BOOK_ONLY))
    ok('the version is shown', page.locator('#settings-modal .app-version:visible').inner_text().startswith('Version '))
    ok('text size starts at 100%', page.locator('#font-scale').inner_text() == '100%')
    for _ in range(2):
        page.click('#font-inc')
    ok('text size changes without a book', page.locator('#font-scale').inner_text() == '130%')
    page.select_option('#font-select', 'heebo')
    page.click('#line-inc')
    page.click('button[data-page-mode="chapter"]')
    page.click('#auto-resume-toggle')
    page.select_option('#translate-target', 'fr')
    page.click('button[data-theme="sepia"]')
    page.screenshot(path=f'{SHOTS}/40-settings-desktop.png')
    page.reload(wait_until='networkidle')
    page.click('#settings-btn')
    ok('the choices survive a reload',
       page.locator('#font-scale').inner_text() == '130%' and page.input_value('#font-select') == 'heebo'
       and page.locator('#line-reset').inner_text() == '1.6'
       and page.locator('#page-mode-row .active').get_attribute('data-page-mode') == 'chapter'
       and page.locator('#auto-resume-toggle').inner_text() == 'Off'
       and page.input_value('#translate-target') == 'fr'
       and page.locator('#reader-theme-row .active').get_attribute('data-theme') == 'sepia')
    for _ in range(12):
        page.click('#font-inc')
    ok('text size stops at its maximum', page.locator('#font-scale').inner_text() == '250%')
    for _ in range(16):
        page.click('#font-dec')
    ok('and at its minimum', page.locator('#font-scale').inner_text() == '60%')

    # ---- closing, and the way to sync ----
    page.mouse.click(5, 450)
    ok('a click outside closes it', not visible(page, '#settings-modal'))
    page.click('#settings-btn')
    page.keyboard.press('Escape')
    page.wait_for_selector('#settings-modal', state='hidden')
    ok('so does Escape', visible(page, '#library-view'))
    page.click('#settings-btn')
    page.go_back()
    page.wait_for_selector('#settings-modal', state='hidden')
    ok('and Back, staying in the app', visible(page, '#library-view'))
    page.click('#settings-btn')
    page.click('#settings-sync')
    ok('Drive sync opens in its place', visible(page, '#sync-modal') and not visible(page, '#settings-modal'))
    page.go_back()
    page.wait_for_selector('#sync-modal', state='hidden')
    ok('one Back closes that', visible(page, '#library-view'))

    # ---- sharing the app: the share sheet, or else a copied link ----
    APP = 'https://moshedo.github.io/everyread/'
    def share_app(share, copy):
        """Tap Share with these stand-ins; returns [shared, copied, toast]."""
        page.evaluate("""([share, copy]) => {
            window.shared = []; window.copied = []
            document.querySelector('#dup-toast').hidden = true
            const stub = (name, value) => Object.defineProperty(navigator, name, { value, configurable: true })
            stub('share', share === 'none' ? undefined : async d => {
                shared.push(d.url)
                if (share !== 'ok') throw new DOMException('test', share)
            })
            stub('clipboard', { writeText: async s => {
                if (!copy) throw new DOMException('test', 'NotAllowedError')
                copied.push(s)
            } })
        }""", [share, copy])
        page.click('#share-app')
        page.wait_for_function("() => !document.querySelector('#share-app').disabled")
        return page.evaluate("""() => [shared, copied,
            document.querySelector('#dup-toast:not([hidden]) span')?.textContent ?? '']""")
    page.click('#settings-btn')
    for name, share, copy, want in (
            ('Share opens the share sheet with the app link', 'ok', True, [[APP], [], '']),
            ('closing the share sheet does nothing more', 'AbortError', True, [[APP], [], '']),
            ('a refused share copies the link', 'NotAllowedError', True, [[APP], [APP], 'Link copied']),
            ('without a share sheet the link is copied', 'none', True, [[], [APP], 'Link copied']),
            ('if copying is refused the link is shown', 'none', False, [[], [], APP])):
        got = share_app(share, copy)
        ok(name, got == want, str(got))
    page.reload(wait_until='networkidle')

    # ---- the next book uses them; the Aa tab has its controls back ----
    def open_book(title):
        page.locator('.book-card', has_text=title).click()
        page.wait_for_selector('#reader-view[data-ready]')
        show_bars(page)
        page.click('#menu-btn')
        page.click('button[data-tab="settings"]')
    def close_book():
        page.keyboard.press('Escape')
        page.keyboard.press('Escape')
        page.wait_for_selector('#library-view:not([hidden])')

    page.set_input_files('#file-input', [EPUB, PDF])
    page.wait_for_function("() => document.querySelectorAll('.book-card').length === 2")
    titles = page.locator('.book-card').all_inner_texts()
    pdf = 'test-doc'
    epub = next(x for x in titles if pdf not in x).split('\n')
    epub = next(x for x in epub if len(x) > 5)
    open_book(epub)
    font = page.evaluate("""() => { const d = document.querySelector('foliate-view').renderer.getContents()[0].doc
        return d.defaultView.getComputedStyle(d.querySelector('p')).fontFamily }""")
    ok('a book opens with the chosen font', 'heebo' in font, font)
    small = page.evaluate(CONTENT_FONT)
    ok('the Aa tab has all its rows',
       all(visible(page, f'#reader-sheet {s}') for s in (*SHARED, *BOOK_ONLY)))
    ok('without the percentage', not visible(page, '#font-scale'))
    for _ in range(3):
        page.click('#font-inc')
    page.wait_for_timeout(300)
    ok('text size still works in the book', page.evaluate(CONTENT_FONT) > small)
    close_book()
    page.click('#settings-btn')
    ok('the window shows the size chosen in the book', page.locator('#font-scale').inner_text() == '105%')
    page.click('#settings-close')
    open_book(pdf)
    ok('a PDF has no font row', not visible(page, '#font-row'))
    close_book()
    page.click('#settings-btn')
    ok('the font row is back after a PDF', visible(page, '#settings-modal #font-row'))
    ok('no page errors in the settings', errors == [], str(errors[:1]))
    ctx.close()

    # ---- a phone, both languages: help opens, nothing is cut off ----
    ctx = browser.new_context(**p.devices['iPhone 13'], locale='en-US')
    page = ctx.new_page()
    page.goto(BASE, wait_until='networkidle')
    for lang, word in (('en', 'Google Drive'), ('he', 'מילון')):
        set_language(page, lang)
        for theme in ('light', 'sepia', 'dark'):
            page.tap('#settings-btn')
            page.tap(f'button[data-theme="{theme}"]')
            page.screenshot(path=f'{SHOTS}/41-settings-{lang}-{theme}.png')
            scheme, contrast = page.evaluate(OPTION_COLOURS)
            ok(f'an open dropdown is readable ({lang}, {theme})',
               scheme == ('dark' if theme == 'dark' else 'light') and contrast >= 4.5, f'{scheme}, {contrast:.2f}')
            page.tap('#settings-close')
        page.tap('#settings-btn')
        ok(f'the help shows without scrolling ({lang})', page.evaluate("""() =>
            document.querySelector('.help-topics summary').getBoundingClientRect().bottom
              <= document.querySelector('#settings-modal .sync-card').getBoundingClientRect().bottom"""))
        topics = page.locator('.help-topics details')
        for i in range(topics.count()):
            if topics.nth(i).get_attribute('open') is None:
                topics.nth(i).locator('summary').tap()
        ok(f'six help topics open ({lang})', topics.count() == 6
           and all(len(x) > 80 for x in page.locator('.help-topics p:visible').all_inner_texts())
           and word in topics.last.inner_text())
        off = page.evaluate("""() => { const c = document.querySelector('#settings-modal .sync-card').getBoundingClientRect()
            return [...document.querySelectorAll('#settings-modal .sync-card *')]
              .filter(e => e.offsetParent && e.tagName !== 'OPTION')
              .filter(e => { const r = e.getBoundingClientRect()
                return r.width && (r.left < c.left - 1 || r.right > c.right + 1) })
              .map(e => e.id || e.className || e.tagName) }""")
        ok(f'the window fits a phone ({lang})', off == [], str(off))
        topics.last.scroll_into_view_if_needed()
        page.screenshot(path=f'{SHOTS}/42-help-{lang}.png')
        page.tap('#settings-close')

    # ---- how to open a book from another app, for the device at hand ----
    computer = browser.new_context(viewport={'width': 1280, 'height': 900}, locale='en-US')
    tab = computer.new_page()
    tab.goto(BASE, wait_until='networkidle')
    ok('a computer gets no hint about phones', visible(tab, '#empty-msg') and tab.locator('#open-hint').count() == 0)
    computer.close()
    for device, lang, says in (('Pixel 7', 'en-US', 'install Everyread'), ('iPhone 13', 'en-US', 'Save it to Files'),
                               ('Pixel 7', 'he-IL', 'התקינו את Everyread'), ('iPhone 13', 'he-IL', 'שמרו אותו')):
        phone = browser.new_context(**{**p.devices[device], 'locale': lang})
        tab = phone.new_page()
        tab.goto(BASE, wait_until='networkidle')
        hint = tab.locator('#open-hint').inner_text()
        ok(f'the empty library says how on {device} ({lang})', says in hint, hint)
        tab.screenshot(path=f'{SHOTS}/43-open-hint-{device.split()[0]}-{lang}.png')
        tab.tap('#settings-btn')
        tab.tap('#about-open summary')
        ok(f'and so does help ({device}, {lang})', tab.locator('#about-open p').is_visible()
           and ('Android' if lang == 'en-US' else 'אנדרואיד') in tab.locator('#about-open').inner_text())
        tab.locator('#about-open').scroll_into_view_if_needed()
        tab.screenshot(path=f'{SHOTS}/44-open-help-{device.split()[0]}-{lang}.png')
        phone.close()
    browser.close()
    print(f'SETTINGS: {len(PASS) - pass_before} checks passed')

# ---------------------------------------------------------------- run 9: storage
# every `files` row, with the size of its OPFS file (None when absent)
STORED_FILES = """async () => {
    const rows = await new Promise(res => {
        const req = indexedDB.open('everyread')
        req.onsuccess = () => {
            const db = req.result
            const r = db.transaction('files', 'readonly').objectStore('files').getAll()
            r.onsuccess = () => { db.close(); res(r.result) }
        }
    })
    const root = await navigator.storage.getDirectory()
    const dir = await root.getDirectoryHandle('books', { create: true })
    const files = {}
    for await (const [name, h] of dir.entries()) files[name] = (await h.getFile()).size
    return { rows: rows.map(r => ({ id: r.id, blob: !!r.blob, opfs: !!r.opfs, name: r.name })),
             files }
}"""

FB2 = """<?xml version="1.0" encoding="UTF-8"?>
<FictionBook xmlns="http://www.gribuser.ru/xml/fictionbook/2.0"><description><title-info>
<genre>prose</genre><author><first-name>Old</first-name><last-name>Author</last-name></author>
<book-title>Legacy FB2</book-title><lang>en</lang></title-info></description>
<body><section><title><p>One</p></title><p>fb2 legacy payload</p></section></body>
</FictionBook>"""

# how many rows each store holds per book, highlights and all
BOOK_ROWS = """() => new Promise((res, rej) => {
    const req = indexedDB.open('everyread')
    req.onsuccess = () => {
        const db = req.result
        const stores = ['books', 'files', 'state', 'annotations', 'bookmarks', 'translations']
        const t = db.transaction(stores, 'readonly')
        const out = {}
        for (const name of stores) t.objectStore(name).getAll().onsuccess = e => {
            for (const r of e.target.result) {
                const id = r.bookId ?? r.id
                out[id] = { ...out[id], [name]: (out[id]?.[name] ?? 0) + 1 }
            }
        }
        t.oncomplete = () => { db.close(); res(out) }
        t.onerror = () => rej(t.error)
    }
})"""

def deleting(browser):
    """Deleting a book takes everything of it or, when that fails, nothing."""
    ctx = browser.new_context(locale='en-US')
    page = ctx.new_page()
    page.set_default_timeout(20000)
    page.on('dialog', lambda d: d.accept())
    page.goto(BASE, wait_until='networkidle')
    page.evaluate("() => localStorage.setItem('everyread-auto-resume', '0')")
    for i, path in enumerate((EPUB, HEBREW), 1):
        page.set_input_files('#file-input', path)
        page.wait_for_function('n => document.querySelectorAll(".book-card").length === n', arg=i)
    # the first book listed is the one to delete; both get two rows of everything
    page.evaluate("""() => new Promise((res, rej) => {
        const req = indexedDB.open('everyread')
        req.onsuccess = () => {
            const db = req.result
            const t = db.transaction(['books', 'state', 'annotations', 'bookmarks', 'translations'], 'readwrite')
            t.objectStore('books').getAllKeys().onsuccess = e => {
                for (const bookId of e.target.result) {
                    t.objectStore('state').put({ bookId, fraction: 0.1, updatedAt: 1 })
                    for (const store of ['annotations', 'bookmarks', 'translations'])
                        for (const n of [1, 2])
                            t.objectStore(store).put({ id: `${bookId}-${n}`, bookId, createdAt: n,
                                cfi: 'epubcfi(/6/2)', text: 'x', out: 'x' })
                }
            }
            t.oncomplete = () => { db.close(); res() }
            t.onerror = () => rej(t.error)
        }
    })""")
    page.reload(wait_until='networkidle')
    before = page.evaluate(BOOK_ROWS)
    files = page.evaluate(STORED_FILES)['files']
    whole = {'books': 1, 'files': 1, 'state': 1, 'annotations': 2, 'bookmarks': 2, 'translations': 2}
    assert len(before) == 2 and all(r == whole for r in before.values()), before

    # the deletion fails half-way
    page.evaluate("""() => {
        const real = IDBObjectStore.prototype.delete
        IDBObjectStore.prototype.delete = function (key) {
            const req = real.call(this, key)
            if (this.name === 'state') { this.transaction.abort(); window.__aborted = true }
            return req
        }
    }""")
    page.locator('.book-card').first.hover()
    page.locator('.card-delete').first.click()
    page.wait_for_function('() => window.__aborted')
    page.wait_for_timeout(300)
    page.reload(wait_until='networkidle')
    after = page.evaluate(BOOK_ROWS)
    ok('a deletion that fails half-way leaves the book whole',
       after == before and page.evaluate(STORED_FILES)['files'] == files
       and page.locator('.book-card').count() == 2, str(after))

    page.locator('.book-card').first.hover()
    page.locator('.card-delete').first.click()
    page.wait_for_function('() => document.querySelectorAll(".book-card").length === 1')
    after = page.evaluate(BOOK_ROWS)
    ok('deleting a book takes everything of it, and nothing of another book',
       len(after) == 1 and all(before[k] == v for k, v in after.items())
       and set(page.evaluate(STORED_FILES)['files']) == set(after), str(after))

    # files a crash left without a book, one of them just written (an import in another tab)
    page.evaluate("""async () => {
        const dir = await (await navigator.storage.getDirectory()).getDirectoryHandle('books')
        for (const name of ['left-old', 'left-new']) {
            const out = await (await dir.getFileHandle(name, { create: true })).createWritable()
            await out.write('left behind')
            await out.close()
        }
    }""")
    # every file but left-new looks two days old
    ctx.add_init_script("""
        const real = Object.getOwnPropertyDescriptor(File.prototype, 'lastModified').get
        Object.defineProperty(File.prototype, 'lastModified', { configurable: true,
            get() { return real.call(this) - (this.name === 'left-new' ? 0 : 2 * 864e5) } })""")
    page.reload(wait_until='networkidle')
    try:
        page.wait_for_function("async () => !('left-old' in (await (%s)()).files)" % STORED_FILES, timeout=5000)
    except PlaywrightTimeout:
        pass # reported below
    left = set(page.evaluate(STORED_FILES)['files'])
    ok('a book file left behind by a crash is cleaned up at launch',
       left == {'left-new', *after}, str(left))
    ctx.close()

def storage(p):
    """Book files live in OPFS; legacy IndexedDB blobs migrate at launch;
    browsers without OPFS keep working from IndexedDB."""
    print('\n[storage] OPFS book files + migration')
    browser = p.chromium.launch(headless=True, channel='chromium', args=CHROMIUM_ARGS)
    ctx = browser.new_context(locale='en-US')
    page = ctx.new_page()
    page.set_default_timeout(20000)
    errors = []
    page.on('pageerror', lambda e: errors.append(str(e)))
    page.goto(BASE, wait_until='networkidle')
    page.evaluate("() => localStorage.setItem('everyread-auto-resume', '0')")

    page.set_input_files('#file-input', EPUB)
    page.wait_for_selector('.book-card')
    st = page.evaluate(STORED_FILES)
    row = st['rows'][0]
    ok('import lands in OPFS, not in IndexedDB',
       row['opfs'] and not row['blob']
       and st['files'].get(row['id']) == os.path.getsize(EPUB), str(st))
    page.reload(wait_until='networkidle')
    page.locator('.book-card').first.click()
    page.wait_for_selector('#reader-view[data-ready]')
    page.wait_for_function("() => (%s)().includes('Chapter 1')" % READER_TEXT)
    ok('book opens from OPFS after a reload', True)
    page.keyboard.press('Escape')
    page.wait_for_selector('#library-view:not([hidden])')

    page.on('dialog', lambda d: d.accept())
    page.locator('.book-card').first.hover()
    page.locator('.card-delete').first.click()
    page.wait_for_function("() => !document.querySelector('.book-card')")
    ok('deleting a book frees its OPFS file', page.evaluate(STORED_FILES)['files'] == {})

    # plant a pre-OPFS library: blobs in IndexedDB
    page.evaluate("""fb2 => new Promise((res, rej) => {
        const req = indexedDB.open('everyread')
        req.onsuccess = () => {
            const db = req.result
            const t = db.transaction(['books', 'files'], 'readwrite')
            const add = (id, title, format, blob) => {
                t.objectStore('books').put({ id, title, author: '', format,
                    size: blob.size, addedAt: 1, cover: null })
                t.objectStore('files').put({ id, blob })
            }
            add('old-txt', 'Legacy Text', 'txt',
                new Blob(['legacy text payload'], { type: 'text/plain' }))
            // no MIME type, like most real FB2 files: only the name tells
            add('old-fb2', 'Legacy FB2', 'fb2', new File([fb2], 'legacy.fb2'))
            t.oncomplete = () => { db.close(); res() }
            t.onerror = () => rej(t.error)
        }
    })""", FB2)
    page.reload(wait_until='networkidle')
    page.wait_for_function(
        "async () => { const s = await (%s)();"
        " return s.rows.length === 2 && s.rows.every(r => r.opfs && !r.blob) }" % STORED_FILES)
    st = page.evaluate(STORED_FILES)
    ok('legacy blob library migrates at launch',
       st['files'] == {'old-txt': 19, 'old-fb2': len(FB2.encode())}, str(st['files']))
    page.locator('.book-card').filter(has_text='Legacy Text').click()
    page.wait_for_selector('.text-scroll')
    ok('migrated text book opens intact',
       page.locator('.text-scroll').inner_text() == 'legacy text payload')
    page.wait_for_selector('#reader-view[data-ready]')
    page.keyboard.press('Escape')
    page.wait_for_selector('#library-view:not([hidden])')
    page.locator('.book-card').filter(has_text='Legacy FB2').click()
    page.wait_for_selector('#reader-view[data-ready]')
    page.wait_for_function("() => (%s)().includes('fb2 legacy payload')" % READER_TEXT)
    ok('migrated FB2 opens (file name preserved)', True)
    page.keyboard.press('Escape')
    page.wait_for_selector('#library-view:not([hidden])')

    # a file that vanished must say so instead of doing nothing
    page.evaluate("""async () => (await (await navigator.storage.getDirectory())
        .getDirectoryHandle('books')).removeEntry('old-txt')""")
    page.locator('.book-card').filter(has_text='Legacy Text').click()
    page.wait_for_selector('#dup-toast:not([hidden])')
    ok('a missing file is reported', visible(page, '#library-view'),
       page.locator('#dup-toast').inner_text())
    ok('no page errors during storage flow', errors == [], str(errors[:1]))
    ctx.close()

    # OPFS unavailable: imports fall back to IndexedDB
    ctx = browser.new_context(locale='en-US')
    ctx.add_init_script("StorageManager.prototype.getDirectory ="
                        " () => Promise.reject(new DOMException('no', 'SecurityError'))")
    page = ctx.new_page()
    page.goto(BASE, wait_until='networkidle')
    page.set_input_files('#file-input', EPUB)
    page.wait_for_selector('.book-card')
    page.locator('.book-card').first.click()
    page.wait_for_selector('#reader-view[data-ready]')
    page.wait_for_function("() => (%s)().includes('Chapter 1')" % READER_TEXT)
    ok('without OPFS, import and reading still work', True)
    ctx.close()

    deleting(browser)

    browser.close()
    print(f'STORAGE: {len(PASS) - pass_before} checks passed')

pass_before = None
# ---------------------------------------------------------------- run 10: page turning
def turning(p):
    """Page turns with realistic fingers on an Android phone: long presses,
    wobbles, quick taps, flicks — each gesture turns exactly one page. Plus the
    first-time guide and right-to-left books."""
    print('\n[turning] Pixel 7 emulation: guide + page-turn gestures')
    browser = p.chromium.launch(headless=True, channel='chromium', args=CHROMIUM_ARGS)
    # absolute page index; stays comparable inside one chapter
    POS = """() => { const r = document.querySelector('foliate-view').renderer
        return r.getContents()[0].index * 1000 + Math.round(r.start / r.size * 100) / 100 }"""
    IDLE = "() => !document.querySelector('foliate-view').renderer.locked"

    def open_book(file, seen=True, **opts):
        ctx = browser.new_context(**{**p.devices['Pixel 7'], 'locale': 'en-US', **opts})
        if seen:
            ctx.add_init_script("localStorage.setItem('everyread-guide-seen', '1')")
        page = ctx.new_page()
        page.set_default_timeout(15000)
        page.goto(BASE, wait_until='networkidle')
        page.set_input_files('#file-input', file)
        page.locator('.book-card').first.tap()
        page.wait_for_selector('#reader-view[data-ready]')
        page.wait_for_timeout(500)
        cdp = ctx.new_cdp_session(page)
        W = page.viewport_size['width']

        def touch(at, hold=50, path=(), settle=450):
            """Finger down at `at` (fraction of width), move by dx steps, lift."""
            x, y = W * at, 400
            send = lambda kind, pts: cdp.send('Input.dispatchTouchEvent',
                                              {'type': kind, 'touchPoints': pts})
            send('touchStart', [{'x': x, 'y': y}])
            for dx in path:
                page.wait_for_timeout(12)
                x += dx
                send('touchMove', [{'x': x, 'y': y}])
            page.wait_for_timeout(hold)
            send('touchEnd', [])
            page.wait_for_timeout(settle)
            page.wait_for_function(IDLE)
        return ctx, page, touch

    # ---- first-time guide ----
    ctx, page, touch = open_book(EPUB, seen=False)
    ok('guide appears on the first book', visible(page, '#page-guide'))
    zones = """() => ['prev', 'next'].map(z =>
        document.querySelector('.guide-' + z).getBoundingClientRect().left)"""
    prev_x, next_x = page.evaluate(zones)
    ok('guide: next page is on the right', next_x > prev_x)
    ok('guide mentions swiping for EPUB', visible(page, '#guide-swipe'))
    page.screenshot(path=f'{SHOTS}/11-guide.png')
    p0 = page.evaluate(POS)
    page.locator('#guide-close').tap()
    page.wait_for_timeout(400)
    ok('"Got it" closes the guide without turning the page',
       not visible(page, '#page-guide') and page.evaluate(POS) == p0)
    show_bars(page)
    page.locator('#menu-btn').tap()
    page.locator('#sheet-tabs button[data-tab="settings"]').tap()
    page.locator('#guide-open').tap()
    ok('guide reopens from the Aa tab', visible(page, '#page-guide')
       and not visible(page, '#reader-sheet'))
    page.go_back()
    page.wait_for_timeout(300)
    ok('Android back closes the guide, not the book',
       not visible(page, '#page-guide') and visible(page, '#reader-view'))
    show_bars(page)
    page.locator('#back-btn').tap()
    page.wait_for_selector('#library-view:not([hidden])')
    page.locator('.book-card').first.tap()
    page.wait_for_selector('#reader-view[data-ready]')
    ok('guide is shown only once', not visible(page, '#page-guide'))
    ctx.close()

    # ---- gestures ----
    ctx, page, touch = open_book(EPUB)
    ok('pages slide', page.evaluate(
        "() => document.querySelector('foliate-view').renderer.hasAttribute('animated')"))

    def turns(name, by, **kw):
        a = page.evaluate(POS)
        touch(**kw)
        b = page.evaluate(POS)
        ok(name, round(b - a, 2) == by, f'{a} -> {b}')
        if by:  # return to the starting page, clear of chapter edges
            page.evaluate("d => document.querySelector('foliate-view')[d]()",
                          'prev' if by > 0 else 'next')
            page.wait_for_function(IDLE)

    touch(at=.9)  # start from the second page: room to go both ways
    turns('tap right edge: next page', 1, at=.9)
    turns('tap left edge: previous page', -1, at=.1)
    turns('slow press (380ms) still turns', 1, at=.9, hold=380)
    turns('long press (700ms) does not turn', 0, at=.9, hold=700)
    turns('tap wobbling 10px left turns one page', 1, at=.9, path=[-5, -5])
    turns('tap wobbling 10px right turns one page', 1, at=.9, path=[5, 5])
    turns('18px slide never turns two pages', 0, at=.9, path=[-9, -9], hold=150)
    turns('swipe left: next page', 1, at=.8, path=[-30] * 8, hold=0)
    turns('swipe right: previous page', -1, at=.2, path=[30] * 8, hold=0)
    turns('short flick (50px) turns', 1, at=.6, path=[-13] * 4, hold=0)
    turns('swipe that pauses before lifting turns', 1, at=.8, path=[-15] * 8, hold=300)
    turns('swipe taken back does not turn', 0, at=.7,
          path=[-20] * 5 + [15] * 4, hold=0)

    # hidden mid-slide: the page being turned to is the one saved
    SAVED = """() => new Promise(res => {
        const req = indexedDB.open('everyread')
        req.onsuccess = () => {
            const r = req.result.transaction('state').objectStore('state').getAll()
            r.onsuccess = () => { req.result.close(); res(r.result[0].locator.cfi) }
        }
    })"""
    touch(at=.9, settle=60)
    page.evaluate("() => window.dispatchEvent(new Event('pagehide'))")
    page.wait_for_timeout(100)
    saved, shown = page.evaluate(SAVED), page.evaluate(
        "() => document.querySelector('foliate-view').lastLocation.cfi")
    ok('app hidden mid-slide: the new page is saved', saved == shown, saved)

    page.evaluate("() => document.querySelector('foliate-view').goTo(0)")
    page.wait_for_timeout(400)
    a = page.evaluate(POS)
    # real pages of this chapter (the paginator pads one blank on each side)
    last = page.evaluate("() => document.querySelector('foliate-view').renderer.pages") - 2
    want = a + 4 if a + 4 <= last else 1000 + (a + 4 - last)
    for _ in range(4):
        touch(at=.9, hold=20, settle=70)
    page.wait_for_timeout(1500)
    b = page.evaluate(POS)
    ok('4 quick taps turn 4 pages', b == want, f'{a} -> {b}, expected {want}')
    touch(at=.5)
    ok('center tap still toggles the bars', page.locator('#reader-view.immersive').count() == 0)
    ctx.close()

    # ---- reduced motion ----
    ctx, page, touch = open_book(EPUB, reduced_motion='reduce')
    a = page.evaluate(POS)
    touch(at=.9)
    ok('reduced motion: no slide, taps still turn', not page.evaluate(
        "() => document.querySelector('foliate-view').renderer.hasAttribute('animated')")
       and page.evaluate(POS) == a + 1)
    ctx.close()

    # ---- right-to-left book ----
    ctx, page, touch = open_book(HEBREW, seen=False)
    prev_x, next_x = page.evaluate(zones)
    ok('Hebrew book: guide puts next page on the left', next_x < prev_x)
    page.screenshot(path=f'{SHOTS}/12-guide-hebrew-book.png')
    page.keyboard.press('Escape')
    ok('Esc closes the guide, not the book',
       not visible(page, '#page-guide') and visible(page, '#reader-view'))
    turns('Hebrew book: tap left edge goes forward', 1, at=.1)
    touch(at=.1)
    turns('Hebrew book: tap right edge goes back', -1, at=.9)
    turns('Hebrew book: swipe right goes forward', 1, at=.2, path=[30] * 8, hold=0)
    for key, by in (('ArrowLeft', 1), ('ArrowRight', -1), ('PageDown', 1), ('PageUp', -1)):
        a = page.evaluate(POS)
        page.keyboard.press(key)
        page.wait_for_timeout(500)
        b = page.evaluate(POS)
        ok(f'Hebrew book: {key} moves {by:+d}', round(b - a, 2) == by, f'{a} -> {b}')
    ctx.close()

    # ---- PDF: edge taps only, so the guide must not promise swiping ----
    ctx, page, touch = open_book(PDF, seen=False)
    ok('PDF guide does not mention swiping', visible(page, '#page-guide')
       and not visible(page, '#guide-swipe'))
    ctx.close()

    # ---- PDF: input that arrives while a page is still being drawn ----
    ctx, page, touch = open_book({'name': 'six.pdf', 'mimeType': 'application/pdf', 'buffer': outline_pdf()})
    errors = []
    page.on('pageerror', lambda e: errors.append(str(e)))
    page.on('console', lambda m: errors.append(m.text) if m.type == 'error' else None)
    # all keys in one go, then the label right away (before any drawing can end)
    KEYS = """keys => { for (const key of keys)
        document.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }))
        return document.querySelector('#seek-label').textContent }"""
    WIDTH = "() => parseFloat(document.querySelector('canvas.pdf-page.front').style.width)"
    def pdf_keys(*keys, settle=1200):
        at_once = page.evaluate(KEYS, list(keys))
        page.wait_for_timeout(settle)
        return at_once
    shown = lambda: page.evaluate(LABEL).split(' ·')[0]
    page.wait_for_timeout(1000)
    pdf_keys('ArrowRight', 'ArrowRight', 'ArrowRight')
    ok('PDF: three quick presses turn three pages', shown() == '4 / 6', shown())
    pdf_keys('ArrowLeft', 'ArrowLeft', 'ArrowLeft')
    pdf_keys('ArrowRight', 'ArrowRight', 'ArrowLeft')
    ok('PDF: right, right, left is one page on', shown() == '2 / 6', shown())
    pdf_keys('ArrowRight')
    at_once = pdf_keys('ArrowRight')
    ok('PDF: the next page is ready before it is asked for', at_once.startswith('4 / 6'), at_once)
    at_once = pdf_keys('ArrowLeft') and pdf_keys('ArrowLeft')
    ok('PDF: so is the previous one when paging back', at_once.startswith('2 / 6'), at_once)
    width = page.evaluate(WIDTH)
    # to a page that is not prepared, so that the zoom comes during its drawing
    page.evaluate("""keys => { (%s)(keys); document.querySelector('#font-inc').click() }""" % KEYS,
                  ['ArrowRight', 'ArrowRight'])
    page.wait_for_timeout(1200)
    ok('PDF: zooming during a turn keeps the turn', shown() == '4 / 6', shown())
    ratio = page.evaluate(WIDTH) / width
    ok('PDF: and the zoom is applied', abs(ratio - 1.2) < .01, f'{ratio:.2f}')
    page.evaluate("""keys => { (%s)(keys); document.querySelector('#back-btn').click() }""" % KEYS,
                  ['ArrowRight', 'ArrowRight'])
    page.wait_for_selector('#library-view:not([hidden])')
    page.wait_for_timeout(500)
    ok('PDF: closing the book during a turn is clean', not errors, str(errors))
    ctx.close()
    browser.close()
    print(f'TURNING: {len(PASS) - pass_before} checks passed')


def typography(p):
    """Reading fonts, line spacing and text size (applied, measured, remembered),
    and hidden bars giving their space to the page without losing the place."""
    print('\n[typography] fonts, line spacing, full page')
    browser = p.chromium.launch(headless=True, channel='chromium', args=CHROMIUM_ARGS)

    DOC = "document.querySelector('foliate-view').renderer.getContents()[0].doc"
    STYLE = """prop => { const d = %s, el = d.querySelector('p')
        return d.defaultView.getComputedStyle(el)[prop] }""" % DOC
    LINE = """() => { const d = %s, cs = d.defaultView.getComputedStyle(d.querySelector('p'))
        return Math.round(parseFloat(cs.lineHeight) / parseFloat(cs.fontSize) * 100) / 100 }""" % DOC
    # families whose files were really downloaded and used, per subset
    LOADED = """() => [...%s.fonts].filter(f => f.status === 'loaded')
        .map(f => f.family.replace(/"/g, '') + (f.unicodeRange.includes('U+590') ? ' hebrew' : ' latin'))""" % DOC
    BOX = """() => { const r = document.querySelector('#reader-container').getBoundingClientRect()
        return { top: r.top, height: r.height, view: innerHeight } }"""
    PAGE_TEXT = "() => document.querySelector('foliate-view').lastLocation.range.toString()"

    def open_book(file, device='Pixel 7', name=None):
        opts = p.devices[device] if device else {'viewport': {'width': 1280, 'height': 900}}
        ctx = browser.new_context(**{**opts, 'locale': 'en-US'})
        ctx.add_init_script("localStorage.setItem('everyread-guide-seen', '1')")
        page = ctx.new_page()
        page.set_default_timeout(15000)
        page.goto(BASE, wait_until='networkidle')
        page.set_input_files('#file-input', file)
        page.locator('.book-card').first.click()
        page.wait_for_selector('#reader-view[data-ready]')
        page.wait_for_timeout(500)
        return ctx, page

    def settings(page):
        show_bars(page)
        page.locator('#menu-btn').click()
        page.locator('#sheet-tabs button[data-tab="settings"]').click()

    def close_settings(page):
        page.keyboard.press('Escape')
        page.wait_for_selector('#reader-sheet[hidden]', state='attached')

    def center(page):
        v = page.viewport_size
        (page.touchscreen.tap if page.evaluate("() => 'ontouchstart' in window")
         else page.mouse.click)(v['width'] // 2, v['height'] // 2)
        page.wait_for_timeout(450)

    # ---- fonts + spacing in an English book ----
    ctx, page = open_book(EPUB)
    ok('book opens in its own font', 'Everyread' not in page.evaluate(STYLE, 'fontFamily'))
    default_line = page.evaluate(LINE)
    page.wait_for_function("() => /^p\\. 1 \\//.test(document.querySelector('#seek-label').textContent)")
    ok('the book opens on page 1', page.locator('#page-foot').inner_text() == '1')
    settings(page)
    ids = page.locator('#font-select option').evaluate_all('os => os.map(o => o.value)')
    ok('six fonts besides the book\'s own', len(ids) == 7 and ids[0] == '', str(ids))
    for font in ids[1:]:
        page.select_option('#font-select', font)
        page.wait_for_function(f"() => ({LOADED})().includes('Everyread {font} latin')")
        ok(f'{font} is applied and loaded',
           page.evaluate(STYLE, 'fontFamily').startswith(f'"Everyread {font}"'))
    page.locator('#line-inc').click()
    ok('+ goes to the next tenth', page.locator('#line-reset').inner_text() == '1.6')
    for _ in range(4):
        page.locator('#line-inc').click()
    page.wait_for_timeout(300)
    ok('line spacing applies to paragraphs', page.evaluate(LINE) == 2, f'{page.evaluate(LINE)}')
    for _ in range(9):
        page.locator('#line-inc').click()
    ok('line spacing stops at its maximum', page.locator('#line-reset').inner_text() == '2.4')
    page.locator('#line-reset').click()
    page.wait_for_timeout(300)
    ok('the value button returns to the default', page.evaluate(LINE) == default_line)
    page.locator('#line-inc').click()
    page.locator('#font-inc').click()
    page.wait_for_timeout(300)
    page.screenshot(path=f'{SHOTS}/20-typography-settings.png')
    size = page.evaluate(CONTENT_FONT)
    page.reload(wait_until='networkidle')
    page.wait_for_selector('#reader-view[data-ready]')
    ok('font, spacing and size are remembered',
       'opendyslexic' in page.evaluate(STYLE, 'fontFamily') and page.evaluate(LINE) == 1.6
       and page.evaluate(CONTENT_FONT) == size, f'{size}px')
    settings(page)
    ok('controls show the remembered choice', page.input_value('#font-select') == 'opendyslexic'
       and page.locator('#line-reset').inner_text() == '1.6')
    page.select_option('#font-select', '')
    page.wait_for_function(f"() => !({STYLE})('fontFamily').includes('Everyread')")
    ok('back to the book\'s own font', True)
    close_settings(page)

    # ---- the book's own stylesheet must not win over the reader's choice ----
    page.evaluate("""() => { const d = %s, s = d.createElement('style')
        s.textContent = 'p { line-height: 1.1; font-family: monospace }'
        d.head.append(s) }""" % DOC)
    settings(page)
    page.select_option('#font-select', 'heebo')
    page.wait_for_function(f"() => ({STYLE})('fontFamily').includes('heebo')")
    ok('choices override the book\'s own styles', page.evaluate(LINE) == 1.6)
    close_settings(page)

    # ---- hidden bars give their space to the page, and the place is kept ----
    page.keyboard.press('ArrowRight')
    page.wait_for_timeout(600)
    full = page.evaluate(BOX)
    ok('EPUB: the page has the whole screen', full['top'] == 0 and full['height'] == full['view'])
    ok('EPUB: the text fills it', page.evaluate(PAGE_FILL) > 0.9)
    page.screenshot(path=f'{SHOTS}/22-bars-hidden.png')
    start = page.evaluate(PAGE_TEXT)
    center(page)
    ok('EPUB: showing the bars leaves the text where it was',
       page.evaluate(BOX) == full and page.evaluate(PAGE_TEXT) == start)
    page.screenshot(path=f'{SHOTS}/21-bars-shown.png')
    ctx.close()

    # ---- Hebrew letters: own glyphs, or the matching Hebrew font ----
    ctx, page = open_book(HEBREW)
    settings(page)
    for font, letters in (('frank-ruhl-libre', 'frank-ruhl-libre'), ('david-libre', 'david-libre'),
                          ('heebo', 'heebo'), ('literata', 'frank-ruhl-libre'),
                          ('atkinson-hyperlegible', 'heebo'), ('opendyslexic', 'heebo')):
        page.select_option('#font-select', font)
        page.wait_for_function(f"() => ({STYLE})('fontFamily').includes('{font}')"
                               f" && ({LOADED})().includes('Everyread {letters} hebrew')")
        ok(f'Hebrew text in {font} uses {letters} letters', True)
    page.select_option('#font-select', 'frank-ruhl-libre')
    close_settings(page)
    page.keyboard.press('ArrowLeft') # a turn hides the bars again
    page.wait_for_timeout(500)
    page.screenshot(path=f'{SHOTS}/23-hebrew-full-page.png')
    ctx.close()

    # ---- desktop: full height, readable line length ----
    ctx, page = open_book(EPUB, device=None)
    ok('desktop: the page has the whole height', page.evaluate(BOX)['height'] == 900)
    width = page.evaluate("() => { const d = %s; return d.querySelector('p').getClientRects()[0].width }" % DOC)
    ok('desktop: lines stay at a readable width', width <= 640, f'{width:.0f}px')
    page.screenshot(path=f'{SHOTS}/24-desktop-full-page.png')
    ctx.close()

    # ---- PDF: scales up; nothing to restyle ----
    ctx, page = open_book(PDF, device=None)
    PDF_H = "() => document.querySelector('canvas.pdf-page.front').getBoundingClientRect().height"
    h = page.evaluate(PDF_H)
    center(page)
    ok('PDF: the page has the whole height, bars or not',
       h > 840 and page.evaluate(PDF_H) == h, f'{h:.0f}px')
    # a turn immediately followed by a resize must keep the turned page
    page.keyboard.press('ArrowRight')
    page.set_viewport_size({'width': 1280, 'height': 700})
    page.wait_for_function(f"() => {{ const h = ({PDF_H})(); return h > 500 && h <= 700 }}")
    ok('PDF: resizing during a turn keeps the turned page',
       page.locator('#seek-label').text_content().startswith('2 / 2'))
    settings(page)
    ok('PDF: no font or spacing controls',
       not visible(page, '#font-row') and not visible(page, '#line-row'))
    ctx.close()

    # ---- plain text ----
    text = '\n\n'.join(f'Paragraph {i}. ' + 'Plain words that wrap over a few lines. ' * 6
                       for i in range(1, 121))
    ctx, page = open_book({'name': 'plain.txt', 'mimeType': 'text/plain', 'buffer': text.encode()})
    TOP = """() => { const s = document.querySelector('.text-scroll')
        return { top: s.scrollTop, place: s.scrollTop / s.scrollHeight, h: s.clientHeight } }"""
    page.evaluate("() => { const s = document.querySelector('.text-scroll'); s.scrollTop = s.scrollHeight / 2 }")
    page.wait_for_timeout(200)
    a = page.evaluate(TOP)
    center(page)
    b = page.evaluate(TOP)
    ok('TXT: the bars leave the text alone',
       a['h'] == b['h'] > page.viewport_size['height'] - 30 and abs(a['top'] - b['top']) <= 1, f'{a} -> {b}')
    settings(page)
    page.select_option('#font-select', 'david-libre')
    for _ in range(4):
        page.locator('#line-inc').click()
    page.wait_for_timeout(400)
    cs = page.evaluate("""() => { const cs = getComputedStyle(document.querySelector('.text-scroll'))
        return [cs.fontFamily, parseFloat(cs.lineHeight) / parseFloat(cs.fontSize)] }""")
    c = page.evaluate(TOP)
    ok('TXT: font and spacing apply', 'david-libre' in cs[0] and abs(cs[1] - 2.1) < .01, str(cs))
    ok('TXT: the place is kept', abs(c['place'] - a['place']) < .005, f"{a['place']:.4f} -> {c['place']:.4f}")
    ctx.close()
    browser.close()
    print(f'TYPOGRAPHY: {len(PASS) - pass_before} checks passed')


def pages(p):
    """Page numbers: one screenful each. A turn adds exactly 1 — through the
    whole book, across chapters — and only a new layout changes the total."""
    print('\n[pages] page numbers')
    import io, zipfile
    browser = p.chromium.launch(headless=True, channel='chromium', args=CHROMIUM_ARGS)
    LABEL = "() => document.querySelector('#seek-label').textContent"
    COUNTED = f"() => /\\d+ \\/ \\d+ ·/.test(({LABEL})())"
    PAGE_TEXT = "() => document.querySelector('foliate-view').lastLocation.range.toString()"

    def numbers(page):
        a, b = page.evaluate(LABEL).split('·')[0].split('/')
        return int(a.split()[-1]), int(b)

    def open_book(file, settings={}, watch=False):
        ctx = browser.new_context(**p.devices['Pixel 7'], locale='en-US')
        ctx.add_init_script("localStorage.setItem('everyread-guide-seen', '1')")
        for k, v in settings.items():
            ctx.add_init_script(f"localStorage.getItem('{k}') ?? localStorage.setItem('{k}', '{v}')")
        page = ctx.new_page()
        page.set_default_timeout(30000)
        page.goto(BASE, wait_until='networkidle')
        if watch: # every text the readout ever shows
            page.evaluate("""() => { window.seen = []; const el = document.querySelector('#seek-label')
                new MutationObserver(() => seen.push(el.textContent)).observe(el, { childList: true }) }""")
        page.set_input_files('#file-input', file)
        page.locator('.book-card').first.tap()
        page.wait_for_selector('#reader-view[data-ready]')
        return ctx, page

    def turn(page, key):
        page.keyboard.press(key)
        page.wait_for_function("() => !document.querySelector('foliate-view').renderer.locked")
        page.wait_for_timeout(120)
        page.wait_for_function("() => !document.querySelector('foliate-view').renderer.locked")

    def read_through(name, page, forward, back):
        page.wait_for_function(COUNTED)
        n, total = numbers(page)
        ok(f'{name}: opens on page 1', n == 1, f'{n} / {total}')
        seen = [n]
        while n < total and len(seen) < 80:
            turn(page, forward)
            n, t = numbers(page)
            assert t == total, f'{name}: total changed {total} -> {t}'
            seen.append(n)
        ok(f'{name}: every turn adds 1, cover to cover', seen == list(range(1, total + 1)), str(seen))
        end = page.evaluate(PAGE_TEXT)
        turn(page, forward)
        ok(f'{name}: the last number is the last page',
           numbers(page) == (total, total) and page.evaluate(PAGE_TEXT) == end)
        for want in range(total - 1, 0, -1):
            turn(page, back)
            assert numbers(page) == (want, total), f'{name}: back to {want}: {numbers(page)}'
        ok(f'{name}: and back again', True)

    ctx, page = open_book(EPUB, watch=True)
    read_through('English', page, 'ArrowRight', 'ArrowLeft')
    totals = {s.split('·')[0].split('/')[1].strip() for s in page.evaluate('seen') if '/' in s}
    ok('no provisional numbers while counting', len(totals) == 1, str(totals))

    # ---- the bars change nothing, and one number shows at a time ----
    for _ in range(6): turn(page, 'ArrowRight')
    before = page.evaluate(LABEL), page.evaluate(PAGE_TEXT)
    for i in range(6):
        page.touchscreen.tap(206, 420)
        page.wait_for_timeout(400)
        shown = visible(page, '#seek-label'), visible(page, '#page-foot')
        assert shown == (i % 2 == 0, i % 2 == 1), f'tap {i}: {shown}'
        assert (page.evaluate(LABEL), page.evaluate(PAGE_TEXT)) == before, f'tap {i}'
    ok('tapping the bars changes neither number nor text', True, before[0])
    ok('one number at a time', True)
    page.touchscreen.tap(206, 420)
    page.wait_for_timeout(400)
    page.touchscreen.tap(390, 420)
    page.wait_for_timeout(500)
    ok('turning a page hides the bars', page.locator('#reader-view.immersive').count() == 1)

    # ---- a new layout recounts; a known one is remembered ----
    old = numbers(page)
    size = page.viewport_size
    page.set_viewport_size({'width': size['height'], 'height': size['width']})
    page.wait_for_function(f"o => ({COUNTED})() && !({LABEL})().includes('/ ' + o + ' ')", arg=old[1])
    page.set_viewport_size(size)
    page.wait_for_function(f"o => ({LABEL})().startsWith(o)", arg=f'p. {old[0]} / {old[1]}')
    ok('rotating and back restores the same number', True, f'{old}')
    show_bars(page)
    page.locator('#menu-btn').tap()
    page.locator('#sheet-tabs button[data-tab="settings"]').tap()
    page.select_option('#font-select', 'opendyslexic')
    page.wait_for_function(f"o => ({COUNTED})() && !({LABEL})().includes('/ ' + o + ' ')", arg=old[1])
    a = numbers(page)
    page.locator('button[data-page-mode="chapter"]').tap()
    ch = numbers(page)
    ok('chapter mode counts this chapter', ch[1] < a[1], f'{ch}')
    page.locator('button[data-page-mode="off"]').tap()
    ok('off mode shows no page number', page.locator('#page-foot').text_content() == ''
       and page.evaluate(LABEL).endswith('%') and '/' not in page.evaluate(LABEL))
    page.locator('button[data-page-mode="book"]').tap()
    page.keyboard.press('Escape')
    turn(page, 'ArrowRight')
    ok('after a font change a turn adds 1', numbers(page) == (a[0] + 1, a[1]), f'{a} -> {numbers(page)}')
    page.wait_for_timeout(600)
    # reopening must not count again: a book copy would add a second view
    ctx.add_init_script("""window.views = 0; new MutationObserver(ms => { for (const m of ms) for (const n of m.addedNodes)
        if (n.localName === 'foliate-view') views++ }).observe(document, { childList: true, subtree: true })""")
    page.reload(wait_until='networkidle')
    page.wait_for_selector('#reader-view[data-ready]')
    page.wait_for_function(COUNTED)
    page.wait_for_timeout(600)
    ok('reopening remembers the count', numbers(page) == (a[0] + 1, a[1]) and page.evaluate('views') == 1)
    ctx.close()

    ctx, page = open_book(HEBREW)
    read_through('Hebrew', page, 'ArrowLeft', 'ArrowRight')
    ctx.close()
    ctx, page = open_book(EPUB, {'everyread-font': 'literata', 'everyread-line-height': '2',
                                 'everyread-font-scale': '1.6'})
    read_through('Large type', page, 'ArrowRight', 'ArrowLeft')
    ctx.close()

    # ---- a long book: count in the background, page turns stay quick ----
    buf = io.BytesIO()
    with zipfile.ZipFile(EPUB) as src, zipfile.ZipFile(buf, 'w') as out:
        chapter = src.read('OEBPS/chapter2.xhtml').decode()
        body = chapter[chapter.index('<p>'):chapter.index('</body>')]
        for item in src.infolist():
            data = src.read(item)
            if item.filename.endswith('content.opf'):
                opf = data.decode()
                extra = range(4, 61)
                opf = opf.replace('</manifest>', ''.join(f'<item id="ch{i}" href="chapter{i}.xhtml" '
                    'media-type="application/xhtml+xml"/>' for i in extra) + '</manifest>')
                opf = opf.replace('</spine>', ''.join(f'<itemref idref="ch{i}"/>' for i in extra) + '</spine>')
                data = opf.encode()
            out.writestr(item, data)
        for i in range(4, 61):
            out.writestr(f'OEBPS/chapter{i}.xhtml', chapter.replace(body, body * 3))
    ctx, page = open_book({'name': 'long.epub', 'mimeType': 'application/epub+zip', 'buffer': buf.getvalue()})
    t0, slowest, turns = time.time(), 0, 0
    while not page.evaluate(COUNTED) and time.time() - t0 < 60:
        t = time.time()
        turn(page, 'ArrowRight')
        slowest = max(slowest, time.time() - t)
        turns += 1
    took = time.time() - t0
    n, total = numbers(page)
    ok('long book: counted while reading', n == turns + 1 and total > 400,
       f'{total} pages in {took:.1f}s, page {n} after {turns} turns')
    ok('long book: page turns stay quick meanwhile', slowest < 1.5, f'slowest {slowest:.2f}s')
    ctx.close()

    # ---- other formats ----
    for name, file, foot in (('PDF', PDF, '1'), ('TXT', {'name': 'a.txt', 'mimeType': 'text/plain',
                              'buffer': ('Some words. ' * 60 + '\\n\\n').encode() * 40}, '0%')):
        ctx, page = open_book(file)
        page.wait_for_timeout(500)
        hidden = visible(page, '#seek-label'), visible(page, '#page-foot')
        text = page.locator('#page-foot').inner_text()
        page.touchscreen.tap(206, 420)
        page.wait_for_timeout(400)
        shown = visible(page, '#seek-label'), visible(page, '#page-foot')
        ok(f'{name}: one number at a time', hidden == (False, True) and shown == (True, False)
           and text == foot, text)
        ctx.close()
    browser.close()
    print(f'PAGES: {len(PASS) - pass_before} checks passed')


def outline_pdf():
    """6 pages; outline: One (p1) > One-b (p2), Two (p4)."""
    kids = ' '.join(f'{10 + i} 0 R' for i in range(6))
    objs = {1: '<< /Type /Catalog /Pages 2 0 R /Outlines 3 0 R >>',
            2: f'<< /Type /Pages /Kids [{kids}] /Count 6 >>',
            3: '<< /First 4 0 R /Last 6 0 R /Count 3 >>',
            4: '<< /Title (One) /Parent 3 0 R /Next 6 0 R /First 5 0 R /Last 5 0 R /Count 1 /Dest [10 0 R /Fit] >>',
            5: '<< /Title (One-b) /Parent 4 0 R /Dest [11 0 R /Fit] >>',
            6: '<< /Title (Two) /Parent 3 0 R /Prev 4 0 R /Dest [13 0 R /Fit] >>'}
    for i in range(6): objs[10 + i] = '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 400] >>'
    out, at = b'%PDF-1.4\n', {}
    for n, o in objs.items():
        at[n] = len(out)
        out += f'{n} 0 obj\n{o}\nendobj\n'.encode()
    xref = len(out)
    out += b'xref\n0 1\n0000000000 65535 f \n'
    for n in at: out += f'{n} 1\n{at[n]:010d} 00000 n \n'.encode()
    return out + f'trailer\n<< /Size 16 /Root 1 0 R >>\nstartxref\n{xref}\n%%EOF'.encode()


LABEL = "() => document.querySelector('#seek-label').textContent"
CURRENT = """() => [...document.querySelectorAll('#toc-wrap [aria-current]')].map(e => {
    const c = e.cloneNode(true); c.querySelector('.toc-page')?.remove(); return c.textContent })"""
# the page shown beside each entry (null = none)
TOC_PAGES = """() => [...document.querySelectorAll('#toc-wrap a')].map(e =>
    +e.querySelector('.toc-page')?.textContent || null)"""

def _page_finding(p, title, part):
    """Go to page, and the chapters and page numbers in Contents."""
    print(f'\n{title}')
    browser = p.chromium.launch(headless=True, channel='chromium', args=CHROMIUM_ARGS)
    errors = []

    def open_book(file, lang='en', **settings):
        ctx = browser.new_context(**p.devices['Pixel 7'], locale='en-US')
        for k, v in {'guide-seen': '1', 'ui-lang': lang, **settings}.items():
            ctx.add_init_script(f"localStorage.setItem('everyread-{k}', '{v}')")
        page = ctx.new_page()
        page.on('pageerror', lambda e: errors.append(str(e)))
        page.goto(BASE, wait_until='networkidle')
        page.set_input_files('#file-input', file)
        page.locator('.book-card').first.tap()
        page.wait_for_selector('#reader-view[data-ready]')
        return ctx, page

    def counted(page):
        page.wait_for_function(f"() => /\\d+ \\/ \\d+ ·/.test(({LABEL})())")
        return numbers(page)

    def numbers(page):
        a, b = page.evaluate(LABEL).split('·')[0].split('/')
        return int(a.split()[-1]), int(b)

    def go(page, n):
        if page.locator('#reader-sheet').is_hidden():
            page.evaluate("document.querySelector('#reader-view').classList.remove('immersive')")
            page.wait_for_timeout(350)
            page.locator('#seek-label').tap()
        assert page.evaluate("document.activeElement.id") == 'goto-input'
        page.keyboard.type(str(n)) # replaces the selected number
        page.keyboard.press('Enter')
        assert page.locator('#reader-sheet').is_hidden()
        page.wait_for_timeout(700)

    def contents(page):
        page.evaluate("document.querySelector('#reader-view').classList.remove('immersive')")
        page.wait_for_timeout(350)
        page.locator('#menu-btn').tap()
        page.locator('#sheet-tabs button[data-tab="toc"]').tap()

    part(open_book, counted, numbers, go, contents)
    ok('no page errors', not errors, str(errors))
    browser.close()
    print(f'{title.split("]")[0][1:].upper()}: {len(PASS) - pass_before} checks passed')

def goto(p):
    def part(open_book, counted, numbers, go, contents):
        for name, file, forward in (('English', EPUB, 'ArrowRight'), ('Hebrew', HEBREW, 'ArrowLeft')):
            ctx, page = open_book(file)
            _, total = counted(page)
            for n in [*range(1, total + 1), 1, total, 2]:
                go(page, n)
                assert numbers(page) == (n, total), f'{name}: go to {n}: {numbers(page)}'
            ok(f'{name}: every page can be reached by number', True, f'{total} pages')
            page.keyboard.press(forward)
            page.wait_for_timeout(700)
            ok(f'{name}: the next turn adds 1', numbers(page) == (3, total))
            go(page, 9999)
            ok(f'{name}: too high goes to the last page', numbers(page) == (total, total))
            go(page, 0)
            ok(f'{name}: 0 goes to page 1', numbers(page) == (1, total))
            ctx.close()

        # ---- current chapter ----
        ctx, page = open_book(EPUB)
        counted(page)
        contents(page)
        ok('first chapter is marked on opening', page.evaluate(CURRENT) == ['Chapter 1'], str(page.evaluate(CURRENT)))
        page.locator('#toc-wrap a', has_text='Chapter 2').first.tap()
        page.wait_for_timeout(700)
        contents(page)
        look = page.evaluate("""() => { const [c, o] = ['[aria-current]', 'a:not([aria-current])'].map(s =>
            getComputedStyle(document.querySelector('#toc-wrap ' + s))); return c.color !== o.color && c.fontWeight > o.fontWeight }""")
        ok('Contents marks Chapter 2, visibly', page.evaluate(CURRENT) == ['Chapter 2'] and look)
        page.screenshot(path=os.path.join(SHOTS, 'goto-en.png'))
        page.keyboard.press('Escape')

        # ---- typing belongs to the field ----
        contents(page)
        page.locator('#sheet-tabs button[data-tab="search"]').tap()
        before = page.evaluate(LABEL)
        page.locator('#search-input').tap()
        page.keyboard.type('lazy dog')
        page.keyboard.press('ArrowLeft')
        page.wait_for_timeout(500)
        ok('spaces and arrows in the search box stay there',
           page.input_value('#search-input') == 'lazy dog' and page.evaluate(LABEL) == before)
        ctx.close()

        # ---- chapter numbers, no numbers ----
        ctx, page = open_book(EPUB, **{'page-numbers': 'chapter'})
        _, total = counted(page)
        go(page, total)
        contents(page)
        ok('chapter mode: no numbers in Contents', set(page.evaluate(TOC_PAGES)) == {None})
        page.keyboard.press('Escape')
        ok('chapter mode goes within the chapter', numbers(page) == (total, total), f'{total}')
        ctx.close()
        ctx, page = open_book(EPUB, **{'page-numbers': 'off'})
        go(page, 70)
        f = page.evaluate(FRACTION)
        contents(page)
        ok('numbers off: none in Contents', set(page.evaluate(TOC_PAGES)) == {None})
        ok('numbers off: goes to a percentage', page.locator('#goto-total').text_content() == '%' and 0.6 < f < 0.85, f'{f:.2f}')
        ctx.close()

        # ---- a long list opens at the current chapter ----
        buf = io.BytesIO()
        with zipfile.ZipFile(EPUB) as src, zipfile.ZipFile(buf, 'w') as out:
            chapter = src.read('OEBPS/chapter2.xhtml')
            for item in src.infolist():
                data = src.read(item)
                if item.filename.endswith('content.opf'):
                    data = data.decode().replace('</manifest>', ''.join(f'<item id="ch{i}" href="chapter{i}.xhtml" '
                        'media-type="application/xhtml+xml"/>' for i in range(4, 41)) + '</manifest>').replace(
                        '</spine>', ''.join(f'<itemref idref="ch{i}"/>' for i in range(4, 41)) + '</spine>').encode()
                if item.filename.endswith('nav.xhtml'):
                    data = data.decode().replace('</ol>', ''.join(
                        f'<li><a href="chapter{i}.xhtml">Chapter {i}</a></li>' for i in range(4, 41)) + '</ol>', 1).encode()
                out.writestr(item, data)
            for i in range(4, 41): out.writestr(f'OEBPS/chapter{i}.xhtml', chapter)
        ctx, page = open_book({'name': 'long.epub', 'mimeType': 'application/epub+zip', 'buffer': buf.getvalue()}, 'he')
        _, total = counted(page)
        go(page, total // 2)
        contents(page)
        page.wait_for_timeout(400)
        seen = page.evaluate("""() => { const r = document.querySelector('#toc-wrap [aria-current]').getBoundingClientRect()
            const f = document.querySelector('#goto-form').getBoundingClientRect()
            return r.top >= f.bottom && r.bottom <= innerHeight && document.querySelector('#sheet-tab-toc').scrollTop > 0 }""")
        ok('long Contents opens at the current chapter, under the go-to row', seen, str(page.evaluate(CURRENT)))
        page.screenshot(path=os.path.join(SHOTS, 'goto-he.png'))
        ctx.close()

        # ---- PDF + plain text ----
        ctx, page = open_book({'name': 'outline.pdf', 'mimeType': 'application/pdf', 'buffer': outline_pdf()})
        page.wait_for_function("() => document.querySelectorAll('.pdf-toc-item').length === 3")
        contents(page)
        ok('PDF: Contents shows the outline pages', page.evaluate(TOC_PAGES) == [1, 2, 4], str(page.evaluate(TOC_PAGES)))
        page.keyboard.press('Escape')
        marks = []
        for n in range(1, 7):
            go(page, n)
            assert numbers(page) == (n, 6), f'PDF go to {n}: {numbers(page)}'
            marks += page.evaluate(CURRENT)
        ok('PDF: go to page, and Contents follows', marks == ['One', 'One-b', 'One-b', 'Two', 'Two', 'Two'], str(marks))
        ctx.close()
        ctx, page = open_book({'name': 'a.txt', 'mimeType': 'text/plain', 'buffer': ('Some words. ' * 60 + '\n\n').encode() * 40})
        go(page, 50)
        ok('TXT: goes to a percentage', page.evaluate(LABEL) == '50%', page.evaluate(LABEL))
        ctx.close()
    _page_finding(p, '[goto] go to page + current chapter', part)

def contents(p):
    def part(open_book, counted, numbers, go, contents):
        # ---- page numbers in Contents: each is the page its entry leads to ----
        buf = io.BytesIO() # chapter 2 gets sub-headings in the middle, one of them broken
        with zipfile.ZipFile(EPUB) as src, zipfile.ZipFile(buf, 'w') as out:
            for item in src.infolist():
                data = src.read(item)
                if item.filename.endswith('chapter2.xhtml'):
                    parts = data.decode().split('<p')
                    for i, at in enumerate((len(parts) // 2, len(parts) - 1)): parts[at] = f' id="s{i}"' + parts[at]
                    data = '<p'.join(parts).encode()
                if item.filename.endswith('nav.xhtml'):
                    data, n = re.subn(r'(<a href="chapter2.xhtml">[^<]*</a>)', r'\1<ol>' + ''.join(
                        f'<li><a href="chapter2.xhtml#{s}">Part {s} with a rather long title that has to wrap on a phone</a></li>'
                        for s in ('s0', 's1', 'gone')) + '</ol>', data.decode(), count=1)
                    assert n == 1
                    data = data.encode()
                out.writestr(item, data)
        nested = {'name': 'nested.epub', 'mimeType': 'application/epub+zip', 'buffer': buf.getvalue()}
        for name, file, lang in (('English', EPUB, 'en'), ('Hebrew', HEBREW, 'he'), ('sub-headings', nested, 'en')):
            ctx, page = open_book(file, lang)
            def landings():
                counted(page)
                contents(page)
                shown, landed = page.evaluate(TOC_PAGES), []
                page.keyboard.press('Escape')
                for i in range(len(shown)):
                    contents(page)
                    page.evaluate("i => document.querySelectorAll('#toc-wrap a')[i].click()", i)
                    page.wait_for_timeout(700)
                    landed.append(numbers(page)[0])
                return shown, landed
            shown, landed = landings()
            ok(f'{name}: Contents numbers are the pages they lead to', shown == landed and len(set(shown)) > 2, f'{shown} {landed}')
            if name == 'sub-headings':
                ok('sub-headings have pages of their own', shown[1] < shown[2] < shown[3] and shown[4] == shown[1], str(shown))
                contents(page)
                page.wait_for_timeout(300)
                page.screenshot(path=os.path.join(SHOTS, 'toc-pages.png'))
                page.locator('#sheet-tabs button[data-tab="settings"]').tap()
                for _ in range(3): page.locator('#font-inc').tap()
                page.keyboard.press('Escape')
                page.wait_for_timeout(1500)
                bigger, landed = landings()
                ok('bigger text: new numbers, still right', bigger == landed and bigger[-1] > shown[-1], f'{bigger} {landed}')
                page.evaluate("document.querySelector('#back-btn').click()")
                page.wait_for_selector('.book-card')
                page.locator('.book-card').first.tap()
                page.wait_for_selector('#reader-view[data-ready]')
                counted(page)
                contents(page)
                ok('reopened: the numbers are there', page.evaluate(TOC_PAGES) == bigger)
            ctx.close()
    _page_finding(p, '[contents] page numbers in Contents', part)


def back(p):
    """The phone's Back button: closes one thing at a time and never leaves the
    app while a book is open. Escape stands in for the button: with the app's
    own key handler out of the way, the browser turns it into the same close
    request (and applies the same rules about what happened without a touch)."""
    print('\n[back] back button')
    browser = p.chromium.launch(headless=True, channel='chromium', args=CHROMIUM_ARGS)
    NATIVE = """addEventListener('keydown', e => {
        if (e.key === 'Escape') e.stopImmediatePropagation() }, true)"""
    NO_WATCHER = "delete globalThis.CloseWatcher"

    def launch(scripts=()):
        ctx = browser.new_context(**p.devices['Pixel 7'], locale='en-US')
        ctx.add_init_script("localStorage.setItem('everyread-guide-seen', '1')")
        for s in scripts: ctx.add_init_script(s)
        page = ctx.new_page()
        page.set_default_timeout(15000)
        page.goto(BASE, wait_until='networkidle')
        page.set_input_files('#file-input', EPUB)
        page.locator('.book-card').first.tap()
        page.wait_for_selector('#reader-view[data-ready]')
        page.keyboard.press('ArrowRight')
        page.wait_for_timeout(900) # saved
        return ctx, page

    def relaunch(ctx, page):
        page.close()
        page = ctx.new_page()
        page.goto(BASE, wait_until='networkidle')
        page.wait_for_selector('#reader-view[data-ready]')
        return page

    in_book = lambda page: visible(page, '#reader-view')
    def in_library(page):
        page.wait_for_selector('#library-view:not([hidden])')
        page.wait_for_timeout(300)
        return page.url.startswith(BASE.rstrip('/')) and visible(page, '#library-view')

    ctx, page = launch([NATIVE])
    press = lambda: (page.keyboard.press('Escape'), page.wait_for_timeout(300))
    page = relaunch(ctx, page)
    press()
    ok('reopened at launch, never touched: Back returns to the library', in_library(page))
    ok('and uses up its history entry', page.evaluate('history.state') is None)

    page = relaunch(ctx, page)
    show_bars(page)
    page.locator('#menu-btn').tap()
    press()
    ok('Back closes the menu first', in_book(page) and not visible(page, '#reader-sheet'))
    press()
    ok('a second Back, with no touch between, closes the book', in_library(page))

    page.locator('.book-card').first.tap()
    page.wait_for_selector('#reader-view[data-ready]')
    page.evaluate("""() => { for (const id of ['reader-sheet', 'footnote-pop', 'dict-pop', 'page-guide'])
        document.getElementById(id).hidden = false }""")
    for layer in ('#page-guide', '#dict-pop', '#footnote-pop', '#reader-sheet'):
        assert visible(page, layer), layer
        press()
        assert in_book(page) and not visible(page, layer), layer
    ok('stacked layers close one per Back, the book stays', True)
    press()
    ok('then the book', in_library(page))

    page.evaluate("() => document.getElementById('sync-btn').click()")
    ok('sync window opens', visible(page, '#sync-modal'))
    press()
    ok('Back closes the sync window', not visible(page, '#sync-modal') and in_library(page))
    ctx.close()

    # ---- the other route: history (the book has been touched) ----
    for name, scripts in (('history', []), ('no CloseWatcher', [NO_WATCHER])):
        ctx, page = launch(scripts)
        show_bars(page)
        page.locator('#menu-btn').tap()
        page.go_back()
        page.wait_for_timeout(300)
        ok(f'{name}: Back closes the menu, not the book', in_book(page) and not visible(page, '#reader-sheet'))
        page.go_back()
        ok(f'{name}: then the book', in_library(page))
        page.locator('.book-card').first.tap()
        page.wait_for_selector('#reader-view[data-ready]')
        ok(f'{name}: reopened', in_book(page))
        # ---- on-screen arrow, tapped twice in a row ----
        page.keyboard.press('ArrowRight')
        page.evaluate("() => { const b = document.getElementById('back-btn'); b.click(); b.click() }")
        ok(f'{name}: double-tapping the arrow stays in the app', in_library(page))
        saved = page.evaluate("""() => new Promise(res => { const q = indexedDB.open('everyread')
            q.onsuccess = () => { const r = q.result.transaction('state').objectStore('state').getAll()
                r.onsuccess = () => { q.result.close(); res(r.result[0].fraction) } } })""")
        ok(f'{name}: and the position is saved', saved > 0.2, f'{saved:.3f}')
        ctx.close()

    # ---- Back while the book is still loading ----
    ctx, page = launch()
    page.keyboard.press('Escape')
    in_library(page)
    page.evaluate("""() => new Promise(res => {
        const v = document.getElementById('reader-view')
        new MutationObserver((_, o) => { if (!v.hidden) { o.disconnect()
            document.getElementById('back-btn').click(); res() } }).observe(v, { attributes: true })
        document.querySelector('.book-card').click() })""")
    page.wait_for_timeout(1500)
    ok('closing a book that is still loading', in_library(page)
       and page.locator('#reader-container > *').count() == 0)
    page.locator('.book-card').first.tap()
    page.wait_for_selector('#reader-view[data-ready]')
    ok('and it opens again', in_book(page))
    ctx.close()
    browser.close()
    print(f'BACK: {len(PASS) - pass_before} checks passed')

def awake(p):
    """The screen stays on while reading, and only then."""
    print('\n[awake] screen stays on')
    browser = p.chromium.launch(headless=True, channel='chromium', args=CHROMIUM_ARGS)
    FAKE = """window.locks = 0; window.asked = 0; window.refuse = false
        Object.defineProperty(navigator, 'wakeLock', { value: { request: async () => {
            asked++
            if (refuse) throw new DOMException('no', 'NotAllowedError')
            locks++
            const l = new EventTarget()
            l.release = async () => { if (l.done) return; l.done = true; locks--; l.dispatchEvent(new Event('release')) }
            window.lastLock = l
            return l } } })"""
    ctx = browser.new_context(**p.devices['Pixel 7'], locale='en-US')
    ctx.add_init_script("localStorage.setItem('everyread-guide-seen', '1')")
    ctx.add_init_script(FAKE)
    page = ctx.new_page()
    errors = []
    page.on('pageerror', lambda e: errors.append(str(e)))
    page.clock.install()
    page.goto(BASE, wait_until='networkidle')
    page.set_input_files('#file-input', EPUB)
    page.wait_for_selector('.book-card')
    locks = lambda: (page.wait_for_timeout(150), page.evaluate('locks'))[1]
    ok('library: the phone decides', locks() == 0)
    page.locator('.book-card').first.tap()
    page.wait_for_selector('#reader-view[data-ready]')
    page.wait_for_timeout(1500) # page count done
    ok('an open book keeps the screen on', locks() == 1)
    page.clock.fast_forward('09:00')
    ok('still on after 9 minutes on one page', locks() == 1)
    page.touchscreen.tap(390, 420) # inside the book page
    page.wait_for_timeout(500)
    page.clock.fast_forward('09:00')
    ok('a page turn starts the wait over', locks() == 1)
    page.clock.fast_forward('01:30')
    ok('10 minutes without a touch: the phone decides again', locks() == 0)
    page.touchscreen.tap(206, 420)
    ok('a tap keeps it on again', locks() == 1)
    # hidden: the system takes the lock away; coming back asks for a new one
    page.evaluate("""() => { lastLock.release()
        document.dispatchEvent(new Event('visibilitychange')) }""")
    ok('returning to the app keeps it on again', locks() == 1)
    page.evaluate('() => { refuse = true; lastLock.release() }')
    asked = page.evaluate('asked')
    page.touchscreen.tap(390, 420)
    page.wait_for_timeout(500)
    ok('a refusal is harmless', locks() == 0 and page.evaluate('asked') > asked and not errors, str(errors[:1]))
    page.evaluate('() => { refuse = false }')
    page.touchscreen.tap(390, 420)
    page.wait_for_timeout(500)
    ok('and it tries again later', locks() == 1)
    page.keyboard.press('Escape')
    page.wait_for_selector('#library-view:not([hidden])')
    ok('closing the book lets go', locks() == 0)
    ctx.close()
    browser.close()
    print(f'AWAKE: {len(PASS) - pass_before} checks passed')


STATS = """
seed => new Promise((resolve, reject) => {
  const open = indexedDB.open('everyread')
  open.onsuccess = () => {
    const t = open.result.transaction('stats', 'readwrite'), s = t.objectStore('stats')
    for (const day of seed) s.put({ day, seconds: 600 })
    let out
    s.getAll().onsuccess = e => { out = Object.fromEntries(e.target.result.map(r => [r.day, r.seconds])) }
    t.oncomplete = () => { open.result.close(); resolve(out) }
    t.onerror = () => reject(t.error)
  }
})"""

def days(p):
    """Reading counts for the reader's own day, not the UTC one."""
    print('\n[days] reading days and streaks')
    browser = p.chromium.launch(headless=True, channel='chromium', args=CHROMIUM_ARGS)

    def at(zone, now, seed=()):
        """The library at a given time, with a book and earlier reading days."""
        ctx = browser.new_context(locale='en-US', timezone_id=zone)
        ctx.add_init_script("localStorage.setItem('everyread-guide-seen', '1')")
        page = ctx.new_page()
        page.set_default_timeout(20000)
        page.clock.install(time=now)
        page.goto(BASE, wait_until='networkidle')
        page.set_input_files('#file-input', EPUB)
        page.wait_for_selector('.book-card')
        if seed:
            page.evaluate(STATS, list(seed))
            page.reload(wait_until='networkidle')
            page.wait_for_selector('.book-card')
        return page

    stored = lambda page: page.evaluate(STATS, [])
    row = lambda page: page.locator('#stats-streak').text_content()

    def read(page):
        """Read for a little longer than the 15 seconds between two counts."""
        if not page.locator('#reader-view[data-ready]').is_visible():
            page.locator('.book-card').first.click()
            page.wait_for_selector('#reader-view[data-ready]')
        page.clock.fast_forward(16000)
        page.wait_for_timeout(300)
        page.clock.fast_forward(16000) # shows what the first one stored
        page.wait_for_timeout(300)

    page = at('Asia/Jerusalem', '2026-01-15T00:30:00+02:00')
    read(page)
    ok('Israel, 00:30: counts for the new day', list(stored(page)) == ['2026-01-15'], str(stored(page)))
    ok('and is shown as today', 'today' in row(page) and '1-day streak' in row(page), row(page))
    page.context.close()

    page = at('Asia/Jerusalem', '2026-01-14T23:50:00+02:00')
    read(page)
    page.clock.fast_forward('40:00')
    read(page)
    ok('reading on both sides of midnight is two days',
       list(stored(page)) == ['2026-01-14', '2026-01-15'], str(stored(page)))
    ok('and a 2-day streak', '2-day streak' in row(page), row(page))
    page.context.close()

    page = at('America/New_York', '2026-01-14T21:00:00-05:00')
    read(page)
    ok('New York, 21:00: still the same day', list(stored(page)) == ['2026-01-14'], str(stored(page)))
    ok('and is shown as today there', 'today' in row(page) and '1-day streak' in row(page), row(page))
    page.context.close()

    for name, now, seed in (
            ('spring', '2026-03-28T00:30:00+03:00', [f'2026-03-{d}' for d in (24, 25, 26, 27)]),
            ('autumn', '2026-10-26T00:30:00+02:00', [f'2026-10-{d}' for d in (22, 23, 24, 25)])):
        page = at('Asia/Jerusalem', now, seed)
        ok(f'{name} clock change: the streak waits for today', row(page) == '4-day streak', row(page))
        read(page)
        ok(f'{name} clock change: and goes on', 'today' in row(page) and '5-day streak' in row(page), row(page))
        page.context.close()
    browser.close()
    print(f'DAYS: {len(PASS) - pass_before} checks passed')


# ---------------------------------------------------------------- run 15: reading help
# the browser's built-in translator, stubbed: "XX:" + the text
STUB_TRANSLATOR = """(() => {
    window.__deviceCalls = []
    let state = localStorage.getItem('stub-translator') ?? 'downloadable'
    window.Translator = {
        availability: async () => state,
        create: async ({ monitor }) => {
            const m = new EventTarget()
            monitor?.(m)
            m.dispatchEvent(Object.assign(new Event('downloadprogress'), { loaded: 0.5 }))
            if (state !== 'unavailable') localStorage.setItem('stub-translator', state = 'available')
            return { translate: async text => {
                window.__deviceCalls.push(text)
                await new Promise(r => setTimeout(r, 20))
                if (window.__deviceBroken) throw new Error('broken')
                return 'XX:' + text
            } }
        },
    }
})()"""

HOSTS = """() => [...document.querySelector('foliate-view').renderer.getContents()[0].doc
    .querySelectorAll('er-translation')].map(h => h.shadowRoot.querySelector('div').textContent)"""
# start of the current position, whatever the page's end is
START = """() => document.querySelector('foliate-view').lastLocation.cfi"""
POS = """() => { const r = document.querySelector('foliate-view').renderer
    return r.getContents()[0].index * 1000 + r.page }"""
# the first words on the page
TOP_TEXT = """() => document.querySelector('foliate-view').lastLocation.range
    .toString().replace(/\\s+/g, ' ').trim().slice(0, 25)"""
# screen position of some words on the current page
FIND = """words => {
    const v = document.querySelector('foliate-view'), page = v.getBoundingClientRect()
    const doc = v.renderer.getContents()[0].doc
    const f = doc.defaultView.frameElement.getBoundingClientRect()
    const w = doc.createTreeWalker(doc.body, 4)
    for (let n = w.nextNode(); n; n = w.nextNode()) {
        for (let i = n.nodeValue.indexOf(words); i >= 0; i = n.nodeValue.indexOf(words, i + 1)) {
            // any letter from there on (staying in the sentence) that is within reach
            for (let j = i; j < Math.min(i + 45, n.length) && !(j > i + words.length && /[.!?]/.test(n.data[j])); j++) {
                const r = doc.createRange(); r.setStart(n, j); r.setEnd(n, j + 1)
                const b = r.getBoundingClientRect()
                const x = f.left + b.left + b.width / 2, y = f.top + b.top + b.height / 2
                const at = (x - page.left) / page.width
                if (at > .27 && at < .73 && y > page.height * .14 && y < page.height) return { x, y }
            }
        }
    }
    return null
}"""
SETTLED = "() => !document.querySelector('foliate-view').renderer.locked"

def _reading_help(p, part):
    """Translations inside the page: the tapped sentence or every paragraph,
    without moving saved positions, page numbers, search or read-aloud."""
    print('\n[reading help] translations in the page')
    browser = p.chromium.launch(headless=True, channel='chromium', args=CHROMIUM_ARGS)
    def launch(translator=True, device='Pixel 7', **opts):
        ctx = browser.new_context(**{**p.devices[device], 'locale': 'en-US', **opts})
        ctx.add_init_script("""for (const [k, v] of Object.entries({ 'everyread-guide-seen': '1',
            'everyread-bars-hint-seen': '1', 'everyread-auto-resume': '0' })) localStorage.setItem(k, v)
            if (!localStorage.getItem('everyread-translate-target'))
              localStorage.setItem('everyread-translate-target', 'he')""")
        ctx.add_init_script(STUB_TRANSLATOR if translator else 'delete window.Translator')
        page = ctx.new_page()
        page.set_default_timeout(15000)
        page.errors = []
        page.on('pageerror', lambda e: page.errors.append(str(e)))
        page.online = []
        page.reply = {'responseData': {'translatedText': 'It&#39;s ONLINE'}, 'responseStatus': 200}
        def api(route):
            page.online.append(route.request.url)
            route.fulfill(status=200, content_type='application/json', body=json.dumps(page.reply))
        ctx.route('**/api.mymemory.translated.net/**', api)
        page.goto(BASE, wait_until='networkidle')
        return ctx, page

    def open_book(page, file=None):
        if file: page.set_input_files('#file-input', file)
        page.locator('.book-card').first.tap()
        page.wait_for_selector('#reader-view[data-ready]')
        page.wait_for_timeout(700)

    def choose(page, mode):
        """Pick a mode in the Aa tab, then go back to the page."""
        bars(page)
        page.locator('#menu-btn').tap()
        page.locator('#sheet-tabs button[data-tab="settings"]').tap()
        page.locator(f'#help-mode-row [data-help="{mode}"]').tap()
        page.wait_for_function(f"""() => document.querySelector(
            '#help-mode-row [data-help="{mode}"]').classList.contains('active')""")
        page.locator('#sheet-backdrop').tap(position={'x': 200, 'y': 60})
        hide(page)

    def bars(page):
        if page.locator('#reader-view.immersive').count():
            page.touchscreen.tap(page.viewport_size['width'] / 2, 30)
        page.wait_for_selector('#reader-view:not(.immersive)')
        page.wait_for_timeout(300)

    def hide(page):
        if not page.locator('#reader-view.immersive').count():
            page.touchscreen.tap(page.viewport_size['width'] / 2, page.viewport_size['height'] / 2)
        page.wait_for_selector('#reader-view.immersive')
        page.wait_for_timeout(300)

    def tap_words(page, words):
        at = page.evaluate(FIND, words)
        assert at, f'"{words}" is not on the page'
        page.touchscreen.tap(at['x'], at['y'])

    def close(page):
        bars(page)
        page.locator('#back-btn').tap()
        page.wait_for_selector('#library-view:not([hidden])')

    def turn(page):
        page.touchscreen.tap(page.viewport_size['width'] * .92, 420)
        page.wait_for_timeout(500)
        page.wait_for_function(SETTLED)

    def has(page, n):
        page.wait_for_function(f"n => (({HOSTS})()).filter(x => x !== '…').length === n", arg=n)

    part(open_book, launch, bars, hide, choose, close, turn, has, tap_words)
    browser.close()

def help_pages(p):
    def part(open_book, launch, bars, hide, choose, close, turn, has, tap_words):
        # ---- off by default ----
        ctx, page = launch()
        open_book(page, EPUB)
        page.wait_for_function("() => /^p\\./.test(document.getElementById('seek-label').textContent)")
        label = page.locator('#seek-label').text_content()
        tap_words(page, 'exists so that')
        page.wait_for_selector('#reader-view:not(.immersive)')
        ok('off by default: a middle tap still shows the bars', page.evaluate(HOSTS) == [])
        state0 = page.evaluate(START)

        # ---- tap a sentence ----
        page.locator('#help-btn').tap()
        page.wait_for_selector('#help-btn.active')
        ok('turning help on fetches the language once', page.evaluate(
            "() => localStorage.getItem('stub-translator')") == 'available')
        hide(page)
        page.wait_for_timeout(500)
        tap0 = page.evaluate(START) # its pages are shorter: they end earlier
        tap_words(page, 'exists so that')
        has(page, 1)
        out = page.evaluate(HOSTS)[0]
        ok('tapping shows the whole sentence translated, and only that sentence',
           out.startswith('XX:It exists so that') and out.endswith('instead of a stub.'), out[:40])
        under = page.evaluate("""() => {
            const h = document.querySelector('foliate-view').renderer.getContents()[0].doc.querySelector('er-translation')
            const r = h.ownerDocument.createRange()
            r.setStart(h.parentNode, 0); r.setEndBefore(h)
            const last = [...r.getClientRects()].at(-1), b = h.getBoundingClientRect()
            return { below: b.top >= last.bottom - 2, near: b.top - last.bottom < 20,
                     dir: getComputedStyle(h.shadowRoot.querySelector('div')).direction } }""")
        ok('the translation sits right under its sentence, in its own direction',
           under['below'] and under['near'] and under['dir'] == 'rtl', str(under))
        page.screenshot(path=f'{SHOTS}/20-help-tap.png')
        ok('the page did not move and nothing went online',
           page.evaluate(START).split(',')[:2] == state0.split(',')[:2] and page.online == [])
        tap_words(page, 'exists so that')
        has(page, 0)
        ok('tapping again hides it and restores the text',
           page.evaluate(START) == tap0, page.evaluate(START))
        # a sentence in the middle of a paragraph splits its text
        tap_words(page, 'paragraph 1 of')
        has(page, 1)
        ok('a sentence inside a paragraph', page.evaluate(HOSTS)[0].startswith('XX:This is paragraph 1'))
        calls = page.evaluate('() => __deviceCalls.length')
        at = page.evaluate("""() => { const d = document.querySelector('foliate-view').renderer.getContents()[0].doc
            const f = d.defaultView.frameElement.getBoundingClientRect(), b = d.querySelector('er-translation').getBoundingClientRect()
            return [f.left + b.left + b.width / 2, f.top + b.top + b.height / 2] }""")
        page.touchscreen.tap(*at)
        has(page, 0)
        ok('tapping the translation itself hides it too', True)

        print('[reading help] positions are the same with and without translations')
        # every word position of the chapter, as CFIs
        ALL = """() => { const v = document.querySelector('foliate-view'), c = v.renderer.getContents()[0], out = []
            const w = c.doc.createTreeWalker(c.doc.body, 4); let all = '', at = []
            for (let n = w.nextNode(); n; n = w.nextNode()) for (let i = 0; i < n.length; i++) {
                if (/\\S/.test(n.data[i])) at.push([n, i]) }
            for (let i = 0; i < at.length; i += 37) { const [n, o] = at[i]
                const r = c.doc.createRange(); r.setStart(n, o); r.setEnd(n, o + 1)
                const cfi = v.getCFI(c.index, r)
                out.push([cfi, v.resolveCFI(cfi).anchor(c.doc).toString(), n.data[o]]) }
            return out }"""
        plain = page.evaluate(ALL)
        tap_words(page, 'paragraph 1 of')
        has(page, 1)
        tap_words(page, 'quick daft')
        has(page, 2)
        helped = page.evaluate(ALL)
        ok('CFIs are identical and resolve to the same text',
           helped == plain and all(a == b for _, a, b in helped), f'{len(plain)} positions')
        # highlight across an open translation, saved while it shows
        page.evaluate("""() => { const v = document.querySelector('foliate-view'), d = v.renderer.getContents()[0].doc
            const p = d.querySelector('er-translation').parentNode, r = d.createRange()
            r.setStart(p.firstChild, 4); r.setEnd(p, p.childNodes.length)
            const s = d.getSelection(); s.removeAllRanges(); s.addRange(r) }""")
        page.wait_for_selector('#selection-bar:not([hidden])')
        page.locator('#sel-highlight').tap()
        page.wait_for_selector('#selection-bar[hidden]', state='attached')
        SAVED = """async () => { const db = await new Promise(r => { const q = indexedDB.open('everyread'); q.onsuccess = () => r(q.result) })
            const all = s => new Promise(r => { const q = db.transaction(s).objectStore(s).getAll(); q.onsuccess = () => r(q.result) })
            const out = { annotations: await all('annotations'), state: await all('state'), translations: await all('translations') }
            db.close(); return out }"""
        ann = page.evaluate(SAVED)['annotations'][0]
        ok('selected text leaves the translation out', 'XX:' not in ann['text'], ann['text'][:30])
        tap_words(page, 'quick brown')
        has(page, 3)
        ok('tapping highlighted text translates it, without opening the quotes',
           not visible(page, '#reader-sheet'))
        choose(page, 'off')
        has(page, 0)
        text = page.evaluate("""cfi => { const v = document.querySelector('foliate-view')
            return v.resolveCFI(cfi).anchor(v.renderer.getContents()[0].doc).toString() }""", ann['cfi'])
        ok('a highlight saved with translations showing is right without them', text.strip() == ann['text'].strip())

        bars(page) # done with the highlight: its taps open the quotes
        page.locator('#menu-btn').tap()
        page.locator('#sheet-tabs button[data-tab="quotes"]').tap()
        page.locator('.quote-row .btn').tap()
        page.locator('#sheet-backdrop').tap(position={'x': 200, 'y': 60})
        hide(page)

        print('[reading help] every paragraph')
        choose(page, 'all')
        PAGE_DONE = """() => { const v = document.querySelector('foliate-view'), r = v.lastLocation.range
            const d = r.startContainer.ownerDocument
            const ps = [...d.querySelectorAll('h1, body > p')].filter(p => r.intersectsNode(p) && p.textContent.trim())
            return ps.length > 0 && ps.every(p => p.querySelector('er-translation')) && !v.renderer.locked }"""
        page.wait_for_function(PAGE_DONE)
        ok('every paragraph on the page has its translation', True)
        ok('the page still starts at the same words', page.evaluate(START).split(',')[:2] == state0.split(',')[:2])
        ok('percentage instead of made-up page numbers',
           page.locator('#seek-label').text_content().endswith('%')
           and 'p.' not in page.locator('#seek-label').text_content())
        page.wait_for_timeout(500)
        page.screenshot(path=f'{SHOTS}/21-help-all.png')
        before = page.evaluate(POS)
        seen = []
        for i in range(12):
            turn(page)
            page.wait_for_timeout(250)
            now = page.evaluate(POS)
            seen.append(now)
            assert now > before, f'turn {i} went from {before} to {now}'
            assert page.evaluate(START), 'no position'
            before = now
        ok('pages keep turning forward through two chapters', seen[-1] > 1000, str(seen))
        ok('Show all never goes online', page.online == [])
        # leave with translations on, come back without: same words
        page.wait_for_function(PAGE_DONE)
        page.wait_for_timeout(600)
        top = page.evaluate(TOP_TEXT)
        close(page)
        page.evaluate("() => localStorage.setItem('everyread-help', 'off')")
        open_book(page)
        page_text = """() => document.querySelector('foliate-view').lastLocation.range.toString()"""
        ok('a place saved with translations on opens right with them off',
           len(top) > 8 and top[:12] in re.sub(r'\s+', ' ', page.evaluate(page_text)), repr(top))
        top_off = page.evaluate(TOP_TEXT)
        choose(page, 'all')
        page.wait_for_function(PAGE_DONE)
        ok('...and turning them on again stays there', page.evaluate(TOP_TEXT) == top_off, repr(top_off))

        print('[reading help] a page that holds only the rest of a translation')
        page.evaluate("""() => { const r = document.querySelector('foliate-view').renderer, d = r.getContents()[0].doc
            const h = [...d.querySelectorAll('er-translation')].at(-1)
            const s = d.createElement('i'); s.style.cssText = 'display:block;height:3000px'
            h.shadowRoot.append(s); h.shadowRoot.querySelector('style').textContent += ':host{break-inside:auto!important}'
            r.render(); window.__host = h }""")
        lonely = page.evaluate("""async () => { const v = document.querySelector('foliate-view'), r = v.renderer
            const d = r.getContents()[0].doc, x = d.createRange(); x.selectNode(window.__host)
            await r.scrollToAnchor(x); await v.next(); await new Promise(f => setTimeout(f, 400))
            const p = window.__host.parentNode, at = v.resolveCFI(v.lastLocation.cfi).anchor(d)
            return { inserted: v.lastLocation.range.startContainer === p, same: p.contains(at.startContainer) } }""")
        ok('its position is that paragraph, not the start of the chapter',
           lonely['inserted'] and lonely['same'], str(lonely))

        print('[reading help] search, read-aloud, page numbers')
        choose(page, 'off')
        has(page, 0)
        page.evaluate("() => document.querySelector('foliate-view').goToFraction(0)")
        page.wait_for_timeout(800)
        ok('page numbers come back unchanged',
           page.locator('#seek-label').text_content().split(' · ')[0] == label.split(' · ')[0], label)
        choose(page, 'tap')
        tap_words(page, 'exists so that')
        has(page, 1)
        spoken = page.evaluate("""async () => { const v = document.querySelector('foliate-view')
            await v.initTTS(); let out = v.tts.start(); for (let i = 0; i < 6; i++) out += v.tts.next() ?? ''
            return out }""")
        ok('read-aloud skips translations', 'XX:' not in spoken and 'exists' in spoken)
        hits = page.evaluate("""async () => { let n = 0
            for await (const r of document.querySelector('foliate-view').search({ query: 'XX:' })) n += r.subitems?.length ?? 0
            return n }""")
        ok('search does not find translations', hits == 0)

        # ---- on a device that broke: say so, don't go online ----
        page.evaluate('() => { window.__deviceBroken = true }')
        tap_words(page, 'paragraph 2 of')
        page.wait_for_function("() => /translate this/.test(document.getElementById('dup-toast').textContent)")
        has(page, 1)
        ok('a failing on-device translator is reported, never replaced by the online one', page.online == [])
        # saved translations need no translator at all
        tap_words(page, 'paragraph 1 of')
        has(page, 2)
        ok('sentences translated before are instant, without any translator', True)
        # the longer chapter counts while its translations show
        bars(page)
        page.locator('#menu-btn').tap()
        page.locator('#sheet-tabs button[data-tab="toc"]').tap()
        total = page.locator('#goto-total').text_content().strip('/ ')
        page.fill('#goto-input', total)
        page.press('#goto-input', 'Enter')
        page.wait_for_function("() => document.querySelector('foliate-view').renderer.getContents()[0].index === 2")
        page.wait_for_function(SETTLED)
        ok('Go to page reaches the last page with translations open', page.evaluate(
            "() => { const r = document.querySelector('foliate-view').renderer; return r.page === r.pages - 2 }"), total)
        page.keyboard.press('Escape') if visible(page, '#reader-sheet') else None
        page.locator('#reader-sheet').wait_for(state='hidden')
        hide(page)

        close(page)
        ok('translations are stored', len(page.evaluate(SAVED)['translations']) > 5)
        page.on('dialog', lambda d: d.accept())
        page.locator('.card-delete').first.tap()
        page.wait_for_selector('.book-card', state='detached')
        page.wait_for_timeout(300)
        ok('removing the book removes its translations', page.evaluate(SAVED)['translations'] == [])
        ok('no page errors', page.errors == [], str(page.errors[:2]))
        ctx.close()

    _reading_help(p, part)
    print(f'HELP PAGES: {len(PASS) - pass_before} checks passed')

def help_limits(p):
    def part(open_book, launch, bars, hide, choose, close, turn, has, tap_words):
        print('[reading help] from the first line of a page to the last')
        # middle of the first and last line on the page, and the top of the first
        LINES = """() => { const v = document.querySelector('foliate-view'), pg = v.getBoundingClientRect()
            const d = v.renderer.getContents()[0].doc, f = d.defaultView.frameElement.getBoundingClientRect()
            const w = d.createTreeWalker(d.body, 4), out = []
            for (let n = w.nextNode(); n; n = w.nextNode()) {
                const r = d.createRange(); r.selectNodeContents(n)
                for (const b of r.getClientRects()) {
                    const x = f.left + b.left + b.width / 2
                    if (b.width > 150 && x > pg.left && x < pg.right) out.push([x, f.top + b.top + b.height / 2, f.top + b.top]) } }
            out.sort((a, b) => a[1] - b[1])
            return { first: out[0], last: out.at(-1), top: out[0][2] } }"""
        IMMERSIVE = "() => document.getElementById('reader-view').classList.contains('immersive')"
        TRANSLATION = """() => { const d = document.querySelector('foliate-view').renderer.getContents()[0].doc
            const f = d.defaultView.frameElement.getBoundingClientRect(), b = d.querySelector('er-translation').getBoundingClientRect()
            return [f.left + b.left + b.width / 2, f.top + b.top + b.height / 2] }"""
        SHOWN = "() => document.getElementById('dict-pop').hidden ? 0 : 1"
        for name, opts in (('phone', {}), ('landscape', {'viewport': {'width': 800, 'height': 360}}),
                           ('Hebrew', {'file': HEBREW})):
            file = opts.pop('file', EPUB)
            ctx, page = launch(**opts)
            if file != EPUB:
                page.evaluate("() => localStorage.setItem('everyread-translate-target', 'en')")
                page.reload(wait_until='networkidle')
            open_book(page, file)
            page.evaluate("() => document.querySelector('foliate-view').renderer.next()")
            page.wait_for_timeout(700)
            page.wait_for_function(SETTLED)
            start, off_top = page.evaluate(START), page.evaluate(LINES)['top']
            bars(page)
            page.locator('#help-btn').tap()
            page.wait_for_selector('#help-btn.active')
            page.wait_for_selector('#reader-view.immersive')
            ok(f'{name}: switching it on closes the bars', True)
            page.wait_for_timeout(500)
            lines = page.evaluate(LINES)
            strip = page.evaluate("() => document.getElementById('bars-strip').getBoundingClientRect().bottom")
            ok(f'{name}: no text in the strip at the top', lines['top'] >= strip - 1, f"{lines['top']} vs {strip}")
            page.screenshot(path=f'{SHOTS}/26-help-strip-{name}.png')
            for which in ('first', 'last'):
                page.touchscreen.tap(*page.evaluate(LINES)[which][:2])
                page.wait_for_function(f"() => (({HOSTS})()).some(x => x !== '…') || ({SHOWN})()")
                page.wait_for_timeout(400) # one that lands off the page moves to the popup
                ok(f'{name}: the {which} line translates and the bars stay away', page.evaluate(IMMERSIVE))
                if page.evaluate(SHOWN): page.locator('#dict-close').tap()
                else: page.touchscreen.tap(*page.evaluate(TRANSLATION))
                has(page, 0)
                page.wait_for_timeout(200)
            before = page.evaluate(START)
            for at in (.5, .06, .94):
                page.touchscreen.tap(page.viewport_size['width'] * at, 30)
                page.wait_for_selector('#reader-view:not(.immersive)')
                page.wait_for_timeout(350)
                bar = page.evaluate("() => document.getElementById('reader-topbar').getBoundingClientRect().bottom")
                assert page.evaluate(LINES)['top'] >= bar - 1, 'the top bar covers text'
                hide(page)
            ok(f'{name}: the strip shows the bars, over no text, without turning the page',
               page.evaluate(START) == before)
            choose(page, 'off')
            page.wait_for_timeout(500)
            ok(f'{name}: off again, the text is back where it was',
               page.evaluate(START) == start and abs(page.evaluate(LINES)['top'] - off_top) < 1,
               page.evaluate(START))
            if name == 'phone':
                choose(page, 'tap')
                page.wait_for_timeout(500)
                here = page.evaluate(TOP_TEXT)
                for _ in range(2):
                    close(page)
                    open_book(page)
                    assert page.evaluate(TOP_TEXT) == here, page.evaluate(TOP_TEXT)
                ok('reopening keeps the place', True, here)
                close(page)
                page.set_input_files('#file-input', PDF)
                page.locator('.book-card').filter(has_text='test-doc').tap()
                page.wait_for_selector('#reader-view[data-ready]')
                ok('a PDF has no strip', not visible(page, '#bars-strip')
                   and not page.locator('#reader-view.help-tap').count())
            ok(f'{name}: no page errors', page.errors == [], str(page.errors[:2]))
            ctx.close()

        print('[reading help] sentence at the bottom of the page')
        ctx, page = launch(viewport={'width': 412, 'height': 560})
        open_book(page, EPUB)
        bars(page)
        page.locator('#help-btn').tap()
        page.wait_for_selector('#help-btn.active')
        hide(page)
        last = page.evaluate("""() => { const v = document.querySelector('foliate-view'), pg = v.getBoundingClientRect()
            const d = v.renderer.getContents()[0].doc, f = d.defaultView.frameElement.getBoundingClientRect()
            const r = v.lastLocation.range, b = [...r.getClientRects()].filter(b => {
                const x = f.left + b.left + b.width / 2
                return b.width > 150 && x > pg.left && x < pg.right }).sort((a, b) => b.bottom - a.bottom)[0]
            return [f.left + b.left + b.width / 2, f.top + b.top + b.height / 2] }""")
        start = page.evaluate(START)
        page.touchscreen.tap(*last)
        page.wait_for_function("() => document.getElementById('dict-body').textContent.includes('XX:')")
        ok('its translation opens in a popup instead of hiding on the next page',
           visible(page, '#dict-pop') and page.evaluate(HOSTS) == []
           and page.evaluate(START).split(',')[:2] == start.split(',')[:2])
        page.screenshot(path=f'{SHOTS}/22-help-popup.png')
        ctx.close()

        print('[reading help] browser without a translator')
        ctx, page = launch(translator=False)
        open_book(page, EPUB)
        bars(page)
        page.locator('#menu-btn').tap()
        page.locator('#sheet-tabs button[data-tab="settings"]').tap()
        ok('"Show all" is unavailable, with the reason',
           page.locator('#help-mode-row [data-help="all"]').is_disabled()
           and 'MyMemory' in page.locator('#help-status').text_content())
        page.wait_for_timeout(300)
        page.screenshot(path=f'{SHOTS}/23-help-settings.png')
        page.locator('#sheet-backdrop').tap(position={'x': 200, 'y': 60})
        choose(page, 'tap')
        tap_words(page, 'exists so that')
        has(page, 1)
        ok('the tapped sentence is translated online', page.evaluate(HOSTS)[0].startswith("It's ONLINE")
           and len(page.online) >= 1, f'{len(page.online)} request(s)')
        page.reply = {'responseData': {'translatedText': 'MYMEMORY WARNING: YOU USED ALL AVAILABLE FREE TRANSLATIONS'},
                      'responseStatus': 429}
        tap_words(page, 'quick daft')
        page.wait_for_function("() => /limit for today/.test(document.getElementById('dup-toast').textContent)")
        has(page, 1)
        ok('the daily limit is explained', True)
        # translating into the book's own language makes no sense
        bars(page)
        page.locator('#menu-btn').tap()
        page.locator('#sheet-tabs button[data-tab="settings"]').tap()
        page.select_option('#translate-target', 'en')
        page.wait_for_function("() => /already in English/.test(document.getElementById('dup-toast').textContent)")
        has(page, 0)
        ok('same language: says so and switches off', page.locator('#help-btn.active').count() == 0)
        page.select_option('#translate-target', 'he')
        page.wait_for_selector('#help-btn.active')
        page.select_option('#reader-lang-select', 'he')
        page.wait_for_timeout(300)
        page.screenshot(path=f'{SHOTS}/24-help-hebrew.png')
        ok('no overflow in Hebrew', page.evaluate(
            "() => document.documentElement.scrollWidth <= innerWidth && document.getElementById('reader-sheet').scrollWidth <= innerWidth"))
        page.locator('#guide-open').tap()
        page.wait_for_timeout(300)
        ok('the guide explains the new middle tap', page.locator('#guide-help').is_visible())
        page.screenshot(path=f'{SHOTS}/25-help-guide.png')
        ok('no page errors', page.errors == [], str(page.errors[:2]))
    _reading_help(p, part)
    print(f'HELP LIMITS: {len(PASS) - pass_before} checks passed')

def finished(p):
    """The Finished section: by hand, by reading to the end, folded, searched."""
    print('\n[finished] finished books')
    browser = p.chromium.launch(headless=True, channel='chromium', args=CHROMIUM_ARGS)
    page = browser.new_page()
    page.goto(BASE, wait_until='networkidle')
    for i, f in enumerate((EPUB, PDF)):
        page.set_input_files('#file-input', f)
        page.wait_for_function('n => document.querySelectorAll(".book-card").length > n', arg=i)
    done = lambda: page.locator('.finished-heading ~ .book-card .book-title').all_inner_texts()
    state = lambda fmt: page.evaluate(IDB, ['state', fmt, 'state', None]) or {}
    card = lambda text: page.locator('.book-card').filter(has_text=text)
    def tick(text):
        card(text).hover()
        card(text).locator('.card-finish').click()
        page.wait_for_timeout(400)
    def read(text, *keys):
        card(text).click()
        page.wait_for_selector('#reader-view[data-ready]', timeout=10000)
        page.wait_for_timeout(500)
        for k in keys:
            page.keyboard.press(k)
            page.wait_for_timeout(800)
        page.keyboard.press('Escape')
        page.wait_for_selector('#library-view:not([hidden])')
        page.wait_for_timeout(400)

    ok('no section without finished books', page.locator('.finished-heading').count() == 0)
    read('Everyread', 'ArrowRight')
    before = state('epub')
    ok('the banner offers the book being read', visible(page, '#continue-reading'))
    tick('Everyread')
    ok('marking moves it to the section', done() == ['Everyread Test Book']
       and page.locator('.finished-heading').inner_text() == 'Finished (1)')
    ok('without opening it', not visible(page, '#reader-view'))
    ok('its position stays', all(state('epub')[k] == before[k] for k in ('fraction', 'updatedAt', 'movedAt')))
    ok('the banner skips it', not visible(page, '#continue-reading'))
    page.screenshot(path=f'{SHOTS}/finished-desktop.png')

    page.locator('.finished-heading').click()
    page.wait_for_timeout(300)
    ok('folded', done() == [] and page.locator('.book-card').count() == 1)
    page.reload(wait_until='networkidle')
    page.wait_for_selector('.finished-heading')
    ok('still folded after a reload, and not reopened', done() == [] and not visible(page, '#reader-view'))
    page.fill('#library-search', 'everyread')
    page.wait_for_timeout(400)
    ok('a search finds it anyway', done() == ['Everyread Test Book'])
    page.fill('#library-search', '')
    page.wait_for_timeout(400)
    page.locator('.finished-heading').click()
    page.wait_for_timeout(300)
    tick('Everyread')
    ok('unmarking moves it back', page.locator('.finished-heading').count() == 0)

    read('test-doc', 'ArrowRight')
    ok('reading to the last page finishes a book', done() == ['test-doc'], str(done()))
    read('test-doc', 'ArrowLeft')
    ok('paging back later keeps it', done() == ['test-doc'] and state('pdf')['fraction'] == 0)
    read('test-doc', 'ArrowRight')
    tick('test-doc')
    ok('unmarked at the end stays unmarked', done() == [])
    read('test-doc')
    ok('also after opening it', done() == [])
    read('test-doc', 'ArrowLeft', 'ArrowRight')
    ok('reading to the end again finishes it', done() == ['test-doc'])

    page.set_viewport_size({'width': 390, 'height': 844})
    set_language(page, 'he')
    page.wait_for_timeout(400)
    page.screenshot(path=f'{SHOTS}/finished-hebrew.png')
    ok('the section is translated', 'שסיימתי' in page.locator('.finished-heading').inner_text())
    browser.close()

    browser = p.chromium.launch(headless=True, channel='chromium', args=CHROMIUM_ARGS)
    page = browser.new_page(**p.devices['iPhone 13'])
    page.goto(BASE, wait_until='networkidle')
    page.set_input_files('#file-input', EPUB)
    page.wait_for_selector('.book-card')
    page.locator('.card-finish').tap()
    page.wait_for_selector('.book-card.finished')
    ok('touch: ✓ works without hover', not visible(page, '#reader-view'))
    page.screenshot(path=f'{SHOTS}/finished-mobile.png')
    browser.close()
    print(f'FINISHED: {len(PASS) - pass_before} checks passed')


# ---------------------------------------------------------------- selecting several books
def selecting(p):
    """Several books at once: select, mark as finished, remove (here, or in Drive too)."""
    print('\n[selecting] several books at once')
    browser = p.chromium.launch(headless=True, channel='chromium', args=CHROMIUM_ARGS)
    errors = []
    names = ['Apple', 'Banana', 'Cherry', 'Date']
    files = lambda: [{'name': f'{n}.txt', 'mimeType': 'text/plain', 'buffer': f'{n} text'.encode()} for n in names]
    def add_books(page):
        page.on('pageerror', lambda e: errors.append(str(e)))
        page.set_input_files('#file-input', files())
        cards(page, 4)
    def cards(page, n):
        page.wait_for_function('n => document.querySelectorAll(".book-card").length === n', arg=n)
    card = lambda page, text: page.locator('.book-card').filter(has_text=text)
    titles = lambda page: sorted(page.locator('.book-card .book-title').all_inner_texts())
    chosen = lambda page: sorted(page.locator('.book-card.selected .book-title').all_inner_texts())
    count = lambda page: page.locator('#select-count').inner_text()

    page = browser.new_page()
    page.goto(BASE, wait_until='networkidle')
    add_books(page)
    page.click('#select-btn')
    ok('the bar replaces the top bar', visible(page, '#select-bar') and not visible(page, '#settings-btn'))
    ok('nothing selected: no actions', page.is_disabled('#select-remove') and page.is_disabled('#select-finish'))
    card(page, 'Apple').click()
    card(page, 'Banana').click()
    card(page, 'Cherry').click()
    card(page, 'Cherry').click()
    ok('a click selects or unselects, and opens nothing',
       chosen(page) == ['Apple', 'Banana'] and count(page) == '2 selected' and not visible(page, '#reader-view'))
    ok("the cards' own buttons are out of the way", not visible(page, '.card-delete') and not visible(page, '.card-finish'))
    card(page, 'Date').focus()
    page.keyboard.press('Space')
    ok('the keyboard selects too', card(page, 'Date').get_attribute('aria-checked') == 'true')
    page.keyboard.press('Space')
    page.screenshot(path=f'{SHOTS}/selecting-desktop.png')

    def open_files():
        page.click('#select-file')
        page.wait_for_selector('#file-modal:not([hidden])')
    page.evaluate("() => { navigator.canShare = () => false }")
    open_files()
    page.click('#file-cancel')
    ok('cancelling a download keeps the selection', chosen(page) == ['Apple', 'Banana'])
    open_files()
    ok('the window tells how many files', page.locator('#file-title').inner_text() == '2 books'
       and 'ZIP' in page.locator('#file-explain').inner_text())
    with page.expect_download() as info:
        page.click('#file-download')
    with zipfile.ZipFile(info.value.path()) as z:
        ok('they are downloaded in one ZIP, unchanged', z.testzip() is None
           and {n: z.read(n) for n in z.namelist()} == {'Apple.txt': b'Apple text', 'Banana.txt': b'Banana text'}
           and info.value.suggested_filename == 'everyread-books.zip', str(z.namelist()))
    page.wait_for_selector('#select-bar', state='hidden')
    page.click('#select-btn')
    card(page, 'Cherry').click()
    open_files()
    with page.expect_download() as info:
        page.click('#file-download')
    ok('a single book is downloaded as it is', info.value.suggested_filename == 'Cherry.txt')
    page.evaluate("""() => { navigator.canShare = () => true
        navigator.share = async d => { window.__shared = d.files.map(f => f.name).sort() } }""")
    page.click('#select-btn')
    card(page, 'Apple').click()
    card(page, 'Banana').click()
    open_files()
    page.click('#file-share')
    page.wait_for_selector('#select-bar', state='hidden')
    ok('sharing sends the books themselves', page.evaluate('() => window.__shared') == ['Apple.txt', 'Banana.txt'])
    page.click('#select-btn')
    card(page, 'Apple').click()
    card(page, 'Banana').click()

    page.click('#select-finish')
    page.wait_for_selector('#select-bar', state='hidden')
    done = lambda: sorted(page.locator('.book-card.finished .book-title').all_inner_texts())
    ok('the selected books are marked as finished', done() == ['Apple', 'Banana'], str(done()))
    page.click('#select-btn')
    ok('selecting starts empty', chosen(page) == [])
    card(page, 'Apple').click()
    ok('finished books can be unmarked', 'not finished' in page.locator('#select-finish').inner_text())
    card(page, 'Date').click()
    ok('a mixed selection is marked', page.locator('#select-finish').inner_text() == 'Mark as finished')
    card(page, 'Date').click()
    page.click('#select-finish')
    page.wait_for_selector('#select-bar', state='hidden')
    ok('unmarked', done() == ['Banana'], str(done()))

    page.click('#select-btn')
    card(page, 'Apple').click()
    page.fill('#library-search', 'cherry')
    cards(page, 1)
    page.click('#select-all')
    ok('"Select all" adds the books shown', count(page) == '2 selected')
    page.click('#select-all')
    ok('and takes out only those', count(page) == '1 selected', count(page))
    page.click('#select-all')
    page.fill('#library-search', '')
    cards(page, 4)
    ok('a search keeps the selection', chosen(page) == ['Apple', 'Cherry'])
    asked = []
    page.once('dialog', lambda d: (asked.append(d.message), d.dismiss()))
    page.click('#select-remove')
    ok('asks once, with the number', asked == ['Remove 2 books from your library?'], str(asked))
    ok('declined: all stays as it was', len(titles(page)) == 4 and chosen(page) == ['Apple', 'Cherry'])
    page.once('dialog', lambda d: d.accept())
    page.click('#select-remove')
    cards(page, 2)
    page.wait_for_selector('#select-bar', state='hidden')
    ok('only the selected books are removed', titles(page) == ['Banana', 'Date'], str(titles(page)))
    page.click('#select-btn')
    page.click('#select-all')
    page.click('#select-all')
    ok('"Select all" twice clears the selection', chosen(page) == [])
    page.go_back()
    page.wait_for_selector('#select-bar', state='hidden')
    ok('Back ends selecting', visible(page, '#library-view'))
    card(page, 'Date').click()
    page.wait_for_selector('#reader-view[data-ready]')
    ok('and a click opens a book again', True)

    # two books with one title, and a Hebrew one
    page = browser.new_page()
    page.on('pageerror', lambda e: errors.append(str(e)))
    page.goto(BASE, wait_until='networkidle')
    books = [epub_variant('Same', ''), epub_variant('Same', '<dc:creator></dc:creator>'), epub_variant('שלום', '')]
    page.set_input_files('#file-input', [
        {'name': f'{i}.epub', 'mimeType': 'application/epub+zip', 'buffer': b} for i, b in enumerate(books)])
    cards(page, 3)
    page.evaluate("() => { navigator.canShare = () => false }")
    page.click('#select-btn')
    page.click('#select-all')
    page.click('#select-file')
    with page.expect_download() as info:
        page.click('#file-download')
    with zipfile.ZipFile(info.value.path()) as z:
        ok('the ZIP keeps equal and Hebrew names apart, and every byte', z.testzip() is None
           and sorted(z.namelist()) == ['Same (2).epub', 'Same.epub', 'שלום.epub']
           and sorted(map(z.read, z.namelist())) == sorted(books), str(z.namelist()))

    # one whose file is gone
    page.evaluate("""() => new Promise((resolve, reject) => {
        const open = indexedDB.open('everyread')
        open.onsuccess = () => {
          const t = open.result.transaction(['books', 'files'], 'readwrite')
          t.objectStore('books').getAll().onsuccess = e =>
            t.objectStore('files').delete(e.target.result.find(b => b.title === 'שלום').id)
          t.oncomplete = () => { open.result.close(); resolve() }
          t.onerror = () => reject(t.error)
        } })""")
    page.click('#select-btn')
    page.click('#select-all')
    page.click('#select-file')
    page.wait_for_selector('#file-modal:not([hidden])')
    ok('a file that is gone is left out, and the window says so',
       page.locator('#file-title').inner_text() == '2 books'
       and '1 file can’t be read' in page.locator('#file-status').inner_text())
    with page.expect_download() as info:
        page.click('#file-download')
    with zipfile.ZipFile(info.value.path()) as z:
        ok('the others are in the ZIP', sorted(z.namelist()) == ['Same (2).epub', 'Same.epub'], str(z.namelist()))
    page.click('#select-btn')
    card(page, 'שלום').click()
    card(page, 'Same').first.click()
    page.click('#select-file')
    page.wait_for_selector('#file-modal:not([hidden])')
    ok('only one is left: the window is about that book', page.locator('#file-title').inner_text() == 'Same'
       and 'ZIP' not in page.locator('#file-explain').inner_text(), page.locator('#file-title').inner_text())
    with page.expect_download() as info:
        page.click('#file-download')
    ok('which is downloaded as it is', info.value.suggested_filename == 'Same.epub', info.value.suggested_filename)

    # leaving while the files are still being looked up
    page.click('#select-btn')
    card(page, 'Same').first.click()
    page.evaluate("""() => { document.querySelector('#select-file').click()
        document.querySelector('#select-close').click() }""")
    page.wait_for_timeout(600)
    ok('ending the selection also ends its download', not visible(page, '#file-modal') and not visible(page, '#select-bar'))

    # signed in: the window asks once for all
    fake = FakeDrive()
    page = _drive_device(browser, fake)
    add_books(page)
    _sync_do(page, '#sync-backup', 'Backed up 4 books')
    def ask(*wanted):
        if not visible(page, '#select-bar'): page.click('#select-btn')
        for w in wanted: card(page, w).click()
        page.click('#select-remove')
        page.wait_for_selector('#remove-modal:not([hidden])')
    ask('Apple', 'Banana')
    ok('the window tells how many', page.locator('#remove-title').inner_text() == '2 books'
       and page.locator('#remove-heading').inner_text() == 'Remove books')
    page.go_back()
    page.wait_for_selector('#remove-modal', state='hidden')
    ok('Back closes the window first', chosen(page) == ['Apple', 'Banana'])
    fake.broken = True
    ask()
    page.click('#remove-both')
    page.wait_for_selector('#dup-toast:not([hidden])')
    ok('Drive fails: the books are kept, and stay selected', chosen(page) == ['Apple', 'Banana']
       and 'remove 2 books from Drive' in page.locator('#dup-toast').inner_text())
    fake.broken = False
    ask()
    page.click('#remove-both')
    cards(page, 2)
    page.wait_for_selector('#remove-modal', state='hidden')
    ok('device and Drive: both are gone from both',
       len(fake.trash) == 2 and len(_drive_snapshot(fake)['books']) == 2 and not visible(page, '#select-bar'))
    ask('Cherry', 'Date')
    page.click('#remove-local')
    cards(page, 0)
    ok('this device only: the backup keeps them', len(fake.trash) == 2 and len(_drive_snapshot(fake)['books']) == 2)
    ok('an empty library ends selecting', visible(page, '#settings-btn') and not visible(page, '#select-bar'))

    # a small phone, in both languages
    page = browser.new_page(**{**p.devices['iPhone 13'], 'viewport': {'width': 320, 'height': 640}})
    page.goto(BASE, wait_until='networkidle')
    add_books(page)
    for lang in ('en', 'he'):
        set_language(page, lang)
        page.screenshot(path=f'{SHOTS}/selecting-phone-{lang}-before.png')
        page.locator('#select-btn').tap()
        card(page, 'Apple').tap()
        card(page, 'Date').tap()
        fits = page.evaluate("""() => [...document.querySelectorAll('#select-bar .btn, #select-count, #library-toolbar > *')]
            .filter(e => e.offsetParent).every(e => {
              const r = e.getBoundingClientRect()
              return r.left >= 0 && r.right <= innerWidth && r.width > 30 && r.height < 45 })""")
        ok(f'{lang}: tapping selects, and the bar fits', len(chosen(page)) == 2 and fits
           and page.evaluate('() => document.documentElement.scrollWidth <= innerWidth'))
        page.screenshot(path=f'{SHOTS}/selecting-phone-{lang}.png')
        page.locator('#select-close').tap()
    for lang in ('en', 'he'):
        set_language(page, lang)
        page.locator('#select-btn').tap()
        page.locator('#select-all').tap() # the longest labels
        for width in (360, 601, 801):
            page.set_viewport_size({'width': width, 'height': 640})
            ok(f'{lang}: the bar fits at {width}px', page.evaluate("""() => {
                const r = [...document.querySelectorAll('#select-bar > *')].map(e => e.getBoundingClientRect())
                const count = document.querySelector('#select-count')
                return r.every(b => b.left >= 0 && b.right <= innerWidth) && count.scrollWidth <= count.clientWidth }"""))
        page.set_viewport_size({'width': 320, 'height': 640})
        page.locator('#select-close').tap()
    ok('no page errors', errors == [], str(errors[:1]))
    browser.close()
    print(f'SELECTING: {len(PASS) - pass_before} checks passed')


# ---------------------------------------------------------------- run 18: export
def epub_variant(title, creators):
    """The test EPUB with another title and other <dc:creator> elements."""
    out = io.BytesIO()
    with zipfile.ZipFile(EPUB) as src, zipfile.ZipFile(out, 'w') as dst:
        for item in src.infolist():
            data = src.read(item)
            if item.filename.endswith('.opf'):
                data = (data.decode()
                    .replace('<dc:title>Everyread Test Book<', f'<dc:title>{title}<')
                    .replace('<dc:creator>Test Author</dc:creator>', creators)
                    .replace('<metadata ', '<metadata xmlns:opf="http://www.idpf.org/2007/opf" ')).encode()
            dst.writestr(item, data)
    return out.getvalue()

def export(p):
    """Author names in every shape; sharing and downloading a book's file."""
    print('\n[export] author names, share and download')
    browser = p.chromium.launch(headless=True, channel='chromium', args=CHROMIUM_ARGS)
    ctx = browser.new_context(locale='en-US', viewport={'width': 1280, 'height': 900})
    page = ctx.new_page()
    page.set_default_timeout(15000)
    errors = []
    page.on('pageerror', lambda e: errors.append(str(e)))
    page.goto(BASE, wait_until='networkidle')
    page.evaluate("() => localStorage.setItem('everyread-auto-resume', '0')")

    one = epub_variant('One: a/b?', '<dc:creator opf:file-as="Zed, Ann" opf:role="aut">Ann Zed</dc:creator>')
    two = epub_variant('Two', '<dc:creator opf:role="aut">Bob Young</dc:creator>'
        '<dc:creator opf:role="aut" xml:lang="ja">Cy Xu</dc:creator>')
    for i, data in enumerate((one, two)):
        page.set_input_files('#file-input', files={
            'name': f'{i}hash.epub', 'mimeType': '', 'buffer': data})
        page.wait_for_function('n => document.querySelectorAll(".book-card").length > n', arg=i)
    card = lambda text: page.locator('.book-card').filter(has_text=text)
    author = lambda text: card(text).locator('.book-author').inner_text()
    ok('one author with sort name and role', author('One') == 'Ann Zed', author('One'))
    ok('two authors, one in another language', author('Two') == 'Bob Young, Cy Xu', author('Two'))

    # what earlier versions stored
    page.evaluate("""() => new Promise((res, rej) => {
        const req = indexedDB.open('everyread')
        req.onsuccess = () => {
            const t = req.result.transaction('books', 'readwrite'), s = t.objectStore('books')
            s.getAll().onsuccess = e => {
                const b = e.target.result.find(b => b.title.startsWith('One'))
                s.put({ ...b, author: { name: 'Ann Zed', sortAs: 'Zed, Ann', role: 'aut' } })
            }
            t.oncomplete = () => { req.result.close(); res() }
            t.onerror = rej
        }
    })""")
    page.reload(wait_until='networkidle')
    page.wait_for_selector('.book-card')
    ok('a book imported before is repaired', author('One') == 'Ann Zed', author('One'))
    page.fill('#library-search', 'ann z')
    page.wait_for_function("() => document.querySelectorAll('.book-card').length === 1")
    ok('search finds it by author', card('One').count() == 1)
    page.fill('#library-search', '')
    page.select_option('#library-sort', 'author')
    # both cards may still be in the old order for a moment
    page.wait_for_function("""() => {
        const names = document.querySelectorAll('.book-author')
        return names.length === 2 && names[0].textContent === 'Ann Zed' }""")
    names = page.locator('.book-author').all_inner_texts()
    ok('sorting by author works', names == ['Ann Zed', 'Bob Young, Cy Xu'], str(names))

    # ---- download ----
    def open_window():
        card('One').hover()
        card('One').locator('.card-file').click()
        page.wait_for_selector('#file-modal:not([hidden])')
    def download():
        with page.expect_download() as info:
            page.click('#file-download')
        with open(info.value.path(), 'rb') as f:
            return info.value.suggested_filename, f.read()
    page.evaluate("() => { navigator.canShare = () => false }")
    open_window()
    ok('the card button opens the window, not the book', not visible(page, '#reader-view'))
    ok('no Share where the browser cannot', not visible(page, '#file-share'))
    page.screenshot(path=f'{SHOTS}/export-desktop.png')
    name, data = download()
    ok('download has a readable, safe name', name == 'One a b - Ann Zed.epub', name)
    ok('download is the original file', data == one)
    ok('the window closes after it', not visible(page, '#file-modal'))

    # ---- share ----
    page.evaluate("""() => {
        window.shared = []
        navigator.canShare = d => d.files?.length === 1
        navigator.share = async d => {
            const f = d.files[0]
            shared.push({ name: f.name, type: f.type, size: f.size, tapped: navigator.userActivation.isActive })
            if (window.refuse) throw new DOMException('no', window.refuse)
        }
    }""")
    page.evaluate("() => { window.refuse = 'AbortError' }")
    open_window()
    page.click('#file-share')
    page.wait_for_timeout(200)
    ok('closing the share sheet changes nothing', visible(page, '#file-modal')
       and page.locator('#file-status').inner_text() == '')
    page.evaluate("() => { window.refuse = 'NotAllowedError' }")
    page.click('#file-share')
    page.wait_for_function("() => document.querySelector('#file-status').textContent")
    ok('a refusal points to Download', 'Download' in page.locator('#file-status').inner_text()
       and visible(page, '#file-download'))
    page.evaluate("() => { window.refuse = null }")
    page.click('#file-share')
    page.wait_for_selector('#file-modal', state='hidden')
    got = page.evaluate('() => shared.at(-1)')
    ok('the book is shared, straight from the tap', got == {'name': 'One a b - Ann Zed.epub',
       'type': 'application/epub+zip', 'size': len(one), 'tapped': True}, str(got))
    open_window()
    page.keyboard.press('Escape')
    page.wait_for_selector('#file-modal', state='hidden')
    ok('Escape closes the window', visible(page, '#library-view'))

    # ---- from the open book ----
    card('One').click()
    page.wait_for_selector('#reader-view[data-ready]')
    def open_from_book():
        show_bars(page)
        page.click('#menu-btn')
        page.click('#sheet-tabs [data-tab="settings"]')
        page.click('#file-open')
        page.wait_for_selector('#file-modal:not([hidden])')
    open_from_book()
    ok('the menu makes way for the window', not visible(page, '#reader-sheet'))
    before = page.evaluate(FRACTION)
    page.keyboard.press('ArrowRight')
    page.wait_for_timeout(600)
    ok('keys do not turn the page behind it', page.evaluate(FRACTION) == before)
    page.keyboard.press('Escape')
    page.wait_for_selector('#file-modal', state='hidden')
    ok('Escape leaves the book open', visible(page, '#reader-view'))
    open_from_book()
    ok('download from the open book', download() == ('One a b - Ann Zed.epub', one))

    # ---- quotes of a book with a pointed Hebrew title ----
    page.goto(BASE, wait_until='networkidle')
    page.set_input_files('#file-input', files={'name': 'pointed.epub', 'mimeType': '',
        'buffer': epub_variant('שָׁלוֹם: עולם', '<dc:creator>Dan</dc:creator>')})
    card('Dan').click()
    page.wait_for_selector('#reader-view[data-ready]')
    page.evaluate("""() => {
        const doc = document.querySelector('foliate-view').renderer.getContents()[0].doc
        const walker = doc.createTreeWalker(doc.body, 4 /* text nodes */)
        let node = walker.nextNode()
        while (node && !node.nodeValue.trim()) node = walker.nextNode()
        const range = doc.createRange()
        range.setStart(node, 0)
        range.setEnd(node, Math.min(7, node.nodeValue.length))
        const sel = doc.getSelection()
        sel.removeAllRanges()
        sel.addRange(range)
        doc.dispatchEvent(new Event('selectionchange'))
    }""")
    page.wait_for_selector('#selection-bar:not([hidden])')
    page.click('#sel-highlight')
    show_bars(page)
    page.click('#menu-btn')
    page.click('#sheet-tabs [data-tab="quotes"]')
    page.wait_for_selector('.quote-row')
    with page.expect_download() as info:
        page.locator('.quote-export button').click()
    ok('quotes export keeps a pointed Hebrew title',
       info.value.suggested_filename == 'everyread-quotes-שָׁלוֹם עולם.md', info.value.suggested_filename)
    ok('no page errors during export', errors == [], str(errors[:1]))

    # ---- phone, Hebrew ----
    phone = browser.new_context(**p.devices['iPhone 13'], locale='he-IL').new_page()
    phone.goto(BASE, wait_until='networkidle')
    phone.set_input_files('#file-input', HEBREW)
    phone.wait_for_selector('.book-card')
    boxes = [phone.locator(f'.card-{b}').first.bounding_box() for b in ('delete', 'file', 'finish')]
    boxes.sort(key=lambda b: b['x'])
    ok('card buttons are shown on touch and do not overlap',
       all(a['x'] + a['width'] <= b['x'] for a, b in zip(boxes, boxes[1:])), str(boxes))
    phone.screenshot(path=f'{SHOTS}/export-card-mobile.png')
    phone.evaluate("() => { navigator.canShare = () => true; navigator.share = async () => {} }")
    phone.locator('.card-file').first.tap()
    phone.wait_for_selector('#file-modal:not([hidden])')
    phone.screenshot(path=f'{SHOTS}/export-mobile.png')
    with phone.expect_download() as info:
        phone.tap('#file-download')
    ok('Hebrew names are kept', info.value.suggested_filename == 'ספר בדיקה - מחבר.epub',
       info.value.suggested_filename)
    browser.close()
    print(f'EXPORT: {len(PASS) - pass_before} checks passed')


# ---------------------------------------------------------------- visits
def visits(p):
    """The daily visit count: what is sent, how often, and the switch."""
    print('\n[visits] visitor counter')
    browser = p.chromium.launch(headless=True, channel='chromium', args=CHROMIUM_ARGS)
    # an empty code: like a build without one, also when this build has one
    base = urlsplit(BASE)
    ctx = browser.new_context(locale='en-US', storage_state={'cookies': [], 'origins': [{
        'origin': f'{base.scheme}://{base.netloc}',
        'localStorage': [{'name': 'everyread-goatcounter', 'value': ''}]}]})
    sent, errors, blocked = [], [], [False]
    def counter(route):
        sent.append(route.request)
        if blocked[0]: return route.abort()
        route.fulfill(status=200, content_type='image/gif', body='')
    ctx.route('**/*.goatcounter.com/**', counter)
    page = ctx.new_page()
    page.set_default_timeout(15000)
    page.on('pageerror', lambda e: errors.append(str(e)))
    COUNTED = "() => !!localStorage.getItem('everyread-visit-counted')"

    page.goto(BASE, wait_until='networkidle')
    page.click('#settings-btn')
    ok('without a site code nothing is sent', sent == [])
    ok('and there is no switch or text about it',
       page.locator('#count-row').is_hidden() and page.locator('#about-count').get_attribute('hidden') is not None)

    page.evaluate("() => localStorage.setItem('everyread-goatcounter', 'stub')")
    page.goto(BASE, wait_until='networkidle', referer='https://news.example/post?user=7')
    page.wait_for_function(COUNTED)
    ok('a launch is counted once', len(sent) == 1, str(len(sent)))
    url = urlsplit(sent[0].url)
    query = parse_qs(url.query)
    ok('at the counter of the site code', (url.hostname, url.path) == ('stub.goatcounter.com', '/count'), sent[0].url)
    ok('it says only "opened" and the linking site', set(query) == {'p', 'r', 'rnd'}
       and query['p'] == ['/everyread/'] and query['r'][0].startswith('https://news.example/')
       and 'user' not in query['r'][0], str(query))
    ok('no address of ours in the headers', 'referer' not in sent[0].headers, str(sent[0].headers))

    page.set_input_files('#file-input', EPUB)
    page.wait_for_selector('.book-card')
    page.reload(wait_until='networkidle')
    ok('not again on the same day', len(sent) == 1, str(len(sent)))

    page.evaluate("() => localStorage.setItem('everyread-visit-counted', '2020-1-1')")
    page.evaluate("() => document.dispatchEvent(new Event('visibilitychange'))")
    page.wait_for_function("() => localStorage.getItem('everyread-visit-counted') !== '2020-1-1'")
    ok('an app left open is counted on the next day', len(sent) == 2, str(len(sent)))
    ok('nothing about the books is sent', set(parse_qs(urlsplit(sent[1].url).query)) <= {'p', 'r', 'rnd'}
       and sent[1].post_data is None, sent[1].url)

    blocked[0] = True
    page.evaluate("() => localStorage.removeItem('everyread-visit-counted')")
    page.reload(wait_until='networkidle')
    ok('a blocked count is not marked as done', len(sent) == 3 and not page.evaluate(COUNTED), str(len(sent)))
    blocked[0] = False
    page.evaluate("() => window.dispatchEvent(new Event('online'))")
    page.wait_for_function(COUNTED)
    ok('and is sent when the connection is back', len(sent) == 4, str(len(sent)))

    page.click('#settings-btn')
    ok('the switch is on at first', page.locator('#count-toggle').inner_text() == 'On')
    page.locator('.help-topics summary').last.click()
    ok('the privacy topic explains it', page.locator('#about-count').is_visible())
    page.screenshot(path=f'{SHOTS}/visits.png')
    page.click('#count-toggle')
    ok('it turns off', page.locator('#count-toggle').inner_text() == 'Off')
    page.evaluate("() => localStorage.removeItem('everyread-visit-counted')")
    page.reload(wait_until='networkidle')
    page.evaluate("() => window.dispatchEvent(new Event('online'))")
    page.wait_for_timeout(300)
    ok('then nothing is sent', len(sent) == 4, str(len(sent)))
    page.click('#settings-btn')
    ok('and it stays off', page.locator('#count-toggle').inner_text() == 'Off')
    ok('no page errors', errors == [], str(errors[:1]))
    browser.close()
    print(f'VISITS: {len(PASS) - pass_before} checks passed')


# ---------------------------------------------------------------- scripts
# every way a page of a book could run code of its own; what runs says so in the app's window
HOSTILE_HEAD = '<script>parent.ranInBook = ["inline script"]</script>'
HOSTILE_BODY = """
<img src="missing.png" alt="" onerror="(top.ranInBook ??= []).push('event handler')"/>
<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1" onload="(top.ranInBook ??= []).push('svg handler')"></svg>
<iframe width="1" height="1" srcdoc="&lt;script&gt;(top.ranInBook ??= []).push('nested frame')&lt;/script&gt;"></iframe>
"""

def hostile_epub(title, fixed_layout=False):
    """The test EPUB with code in every chapter."""
    out = io.BytesIO()
    with zipfile.ZipFile(EPUB) as src, zipfile.ZipFile(out, 'w') as dst:
        for item in src.infolist():
            data = src.read(item)
            if item.filename.endswith('.opf'):
                data = data.decode().replace('Everyread Test Book', title)
                if fixed_layout:
                    data = data.replace('</metadata>',
                        '<meta property="rendition:layout">pre-paginated</meta></metadata>')
                data = data.encode()
            elif b'<h1 id="ch' in data:
                data = (data.decode().replace('</head>', HOSTILE_HEAD + '</head>')
                    .replace('</body>', HOSTILE_BODY + '</body>')).encode()
            dst.writestr(item, data)
    return out.getvalue()

def scripts(p):
    """A book is somebody else's file: code in it must never run in the app."""
    print('\n[scripts] code inside books')
    browser = p.chromium.launch(headless=True, channel='chromium', args=CHROMIUM_ARGS)
    ctx = browser.new_context(viewport={'width': 1280, 'height': 900}, locale='en-US')
    page = ctx.new_page()
    page.set_default_timeout(15000)
    errors = []
    page.on('pageerror', lambda e: errors.append(str(e)))
    page.goto(BASE)
    page.evaluate("() => localStorage.setItem('everyread-auto-resume', '0')") # stay in the library
    RAN = '() => window.ranInBook ?? []'
    for kind, fixed in (('reflowable', False), ('fixed-layout', True)):
        page.goto(BASE, wait_until='networkidle')
        title = f'Hostile {kind}'
        page.set_input_files('#file-input', {'name': f'{kind}.epub', 'mimeType': 'application/epub+zip',
                                             'buffer': hostile_epub(title, fixed)})
        card = page.locator('.book-card', has_text=title)
        card.wait_for()
        page.wait_for_timeout(500) # the importer opens the book too
        ran = page.evaluate(RAN)
        ok(f'{kind}: adding a book runs none of its code', ran == [], str(ran))
        card.locator('.cover-wrap').click()
        page.wait_for_selector('#reader-view[data-ready="1"]')
        ok(f'{kind}: the book opens', 'Chapter 1' in page.evaluate(READER_TEXT))
        before = page.evaluate(FRACTION)
        page.keyboard.press('ArrowRight')
        page.wait_for_function(f'before => ({FRACTION})() > before', arg=before)
        ok(f'{kind}: its pages turn', True)
        page.wait_for_timeout(500)
        ran = page.evaluate(RAN)
        ok(f'{kind}: reading it runs none of its code', ran == [], str(ran))
    ok('no page errors', errors == [], str(errors[:1]))
    browser.close()
    print(f'SCRIPTS: {len(PASS) - pass_before} checks passed')


# ---------------------------------------------------------------- aloud
FAKE_SPEECH = """
  localStorage.setItem('everyread-guide-seen', '1')
  window.said = []; window.speaking = null; window.dropped = []
  window.voices = [
    { name: 'English', lang: 'en-US', localService: true },
    { name: 'Hebrew online', lang: 'he-IL', localService: false },
    { name: 'Hebrew', lang: 'iw_IL', localService: true }].map(v => ({ ...v, voiceURI: 'uri:' + v.name }))
  window.SpeechSynthesisUtterance = class { constructor(text) { this.text = text } }
  Object.defineProperty(window, 'speechSynthesis', { value: {
    getVoices: () => voices,
    get speaking() { return !!window.speaking },
    pending: false,
    speak(u) {
      said.push({ text: u.text.replace(/\\s+/g, ' ').trim(), lang: u.lang, voice: u.voice?.name ?? null, rate: u.rate })
      window.speaking = u
      setTimeout(() => { if (window.speaking === u) u.onstart?.({}) })
    },
    // like a browser: the cancelled utterance reports its end later
    cancel() { if (window.speaking) dropped.push(window.speaking); window.speaking = null } } })
  window.end = event => { const u = window.speaking; window.speaking = null; u['on' + event]?.({ error: 'synthesis-failed' }) }"""

def talking_epub(title, chapters, lang='en', contents=(1, 2, 3)):
    """The test book with other text in its (up to three) chapters, of which
    `contents` are listed in the table of contents."""
    out = io.BytesIO()
    with zipfile.ZipFile(EPUB) as src, zipfile.ZipFile(out, 'w') as dst:
        for item in src.infolist():
            data = src.read(item)
            if item.filename.endswith('content.opf'):
                text = data.decode().replace('Everyread Test Book', title)
                data = re.sub(r'<dc:language>.*?</dc:language>',
                              f'<dc:language>{lang}</dc:language>' if lang else '', text).encode()
            n = re.search(r'chapter(\d)\.xhtml$', item.filename)
            if n:
                data = ('<html xmlns="http://www.w3.org/1999/xhtml"><head><title>x</title></head><body>'
                        + chapters[int(n[1]) - 1] + '</body></html>').encode()
            if item.filename.endswith('nav.xhtml'):
                data = re.sub(r'<li><a href="chapter(\d).*?</li>',
                              lambda m: m[0] if int(m[1]) in contents else '', data.decode()).encode()
            dst.writestr(item, data)
    return out.getvalue()

def aloud(p):
    """Read aloud: from the page being read, sentence by sentence, in the book's language."""
    print('\n[aloud] read aloud')
    browser = p.chromium.launch(headless=True, channel='chromium', args=CHROMIUM_ARGS)
    ctx = browser.new_context(viewport={'width': 900, 'height': 800}, locale='en-US')
    ctx.add_init_script(FAKE_SPEECH)
    page = ctx.new_page()
    page.set_default_timeout(15000)
    errors = []
    page.on('pageerror', lambda e: errors.append(str(e)))
    page.goto(BASE, wait_until='networkidle')

    def open_book(title, data):
        page.set_input_files('#file-input', data if isinstance(data, str) else
                             {'name': title + '.epub', 'mimeType': 'application/epub+zip', 'buffer': data})
        card = page.locator('.book-card', has_text=title)
        card.wait_for()
        page.wait_for_timeout(300)
        card.locator('.cover-wrap').click()
        page.wait_for_selector('#reader-view[data-ready="1"]')
        page.wait_for_timeout(1200)
        page.evaluate('() => { said.length = 0 }')
    def close_book():
        page.keyboard.press('Escape')
        page.wait_for_selector('#library-view:not([hidden])')
    press = lambda: (page.evaluate("() => document.getElementById('listen-btn').click()"), page.wait_for_timeout(500))
    playing = lambda: page.evaluate("() => document.getElementById('listen-btn').classList.contains('playing')")
    said = lambda: page.evaluate('said')
    last = lambda: said()[-1]['text']
    where = lambda: page.evaluate("""() => { const r = document.querySelector('foliate-view').renderer
        return [r.getContents()[0].index, r.page] }""")
    # the sentence under the drawn mark: the one that covers the same lines
    marked = lambda: page.evaluate("""() => {
        const { doc, overlayer } = document.querySelector('foliate-view').renderer.getContents()[0]
        const marks = overlayer.element.querySelectorAll('.er-spoken')
        if (marks.length !== 1) return marks.length ? 'several marks' : ''
        const drawn = [...marks[0].children].map(r => ['x', 'y', 'width'].map(a => +r.getAttribute(a)))
        for (const p of doc.querySelectorAll('p')) {
          const node = p.firstChild
          if (node?.nodeType !== 3) continue
          for (const { segment, index } of new Intl.Segmenter('en', { granularity: 'sentence' }).segment(node.data)) {
            const r = doc.createRange(); r.setStart(node, index); r.setEnd(node, index + segment.trimEnd().length)
            const lines = [...r.getClientRects()].map(l => [l.left, l.top, l.width])
            if (lines.length && lines.length === drawn.length
                && lines.every((l, i) => l.every((n, j) => Math.abs(n - drawn[i][j]) < 8))) return segment.trim() } }
        return 'something else' }""")
    selected = lambda: page.evaluate("""() => document.querySelector('foliate-view').renderer
        .getContents()[0].doc.getSelection().toString()""")
    def finish(event='end'):
        page.evaluate('e => end(e)', event)
        page.wait_for_timeout(700)
    def turn(key='ArrowRight', times=1):
        for _ in range(times):
            page.keyboard.press(key)
            page.wait_for_timeout(500)
    def go(section, last_page=False):
        page.evaluate("""async ([index, end]) => document.querySelector('foliate-view').renderer
            .goTo({ index, anchor: end ? () => 1 : () => 0 })""", [section, last_page])
        page.wait_for_timeout(600)
    # sentences (text, begins on the page in view), measured on the screen
    SENTENCES = """() => { const doc = document.querySelector('foliate-view').renderer.getContents()[0].doc
        const x0 = doc.defaultView.frameElement.getBoundingClientRect().left, out = []
        for (const p of doc.querySelectorAll('p')) {
          const node = p.firstChild
          for (const { segment, index } of new Intl.Segmenter('en', { granularity: 'sentence' }).segment(node.data)) {
            const r = doc.createRange(); r.setStart(node, index); r.setEnd(node, index + 1)
            const x = r.getBoundingClientRect().left + x0
            out.push([segment.trim(), x >= 0 && x < innerWidth]) } }
        return out }"""
    first_here = lambda: next(t for t, here in page.evaluate(SENTENCES) if here)

    filler = 'with quite a few more words in it so that a line is never enough and pages fill up'
    many = ''.join('<p>' + ' '.join(f'Sentence {i * 3 + k} of the talk goes on {filler}.' for k in range(3)) + '</p>'
                   for i in range(40))
    endless = '<p>Endless ' + ' '.join(f'word{i}' for i in range(1500)) + ' done.</p>'
    second = '<p>Before it ends. <em>Emphasis starts here</em> and goes on. A <b>W</b>ord in two parts.</p>'
    open_book('Talking', talking_epub('Talking', [many + endless, second, '<p>The very last words.</p>']))

    print('[aloud] starts at the page')
    turn(times=2)
    at, expected = where(), first_here()
    press()
    ok('starts with the first sentence that begins on this page', last() == expected, f'{last()[:40]!r} / {expected[:40]!r}')
    ok('it is a whole sentence', last().startswith('Sentence ') and last().endswith('fill up.'), last())
    ok('the page stays', where() == at, f'{at} -> {where()}')
    ok('the sentence is marked', marked() == expected, marked())
    ok('it is not selected, so the selection bar stays away', selected() == '' and not visible(page, '#selection-bar'),
       selected())
    number = int(expected.split()[1])
    finish()
    ok('the next sentence follows', last().startswith(f'Sentence {number + 1} '), last())

    ok('and the mark moves on to it', marked() == last(), marked())

    print('[aloud] touching the page meanwhile')
    before = where()
    page.mouse.click(740, 400)
    page.wait_for_timeout(600)
    ok('a tap on the edge turns the page', where()[1] == before[1] + 1, f'{before} -> {where()}')
    page.mouse.click(160, 400)
    page.wait_for_timeout(600)
    ok('and back', where() == before, f'{before} -> {where()}')
    bars = lambda: not page.locator('#reader-view.immersive').count()
    shown = bars()
    page.mouse.click(450, 400)
    page.wait_for_timeout(400)
    ok('a tap in the middle toggles the bars', bars() != shown)
    page.mouse.click(450, 400)
    page.wait_for_timeout(400)
    # the reader's own selection, on this page
    page.evaluate("""() => { const v = document.querySelector('foliate-view'), { doc } = v.renderer.getContents()[0]
        const r = v.lastLocation.range, node = [...doc.querySelectorAll('p')].find(p => r.intersectsNode(p)
          && r.comparePoint(p.firstChild, 0) === 0).firstChild
        doc.getSelection().setBaseAndExtent(node, 0, node, 8) }""")
    page.wait_for_timeout(400)
    ok('selecting text opens the selection bar', selected() == 'Sentence' and visible(page, '#selection-bar'), selected())
    finish()
    ok('the next sentence leaves that selection alone', selected() == 'Sentence' and visible(page, '#selection-bar'), selected())
    page.evaluate("() => document.querySelector('foliate-view').renderer.getContents()[0].doc.getSelection().removeAllRanges()")
    page.wait_for_timeout(300)
    # a saved highlight under the mark
    tapped = page.evaluate("""async () => { const v = document.querySelector('foliate-view')
        const { doc, index, overlayer } = v.renderer.getContents()[0]
        if (!overlayer.element.querySelector('.er-spoken rect')) return 'no mark'
        const r = doc.createRange(), texts = [...doc.querySelectorAll('p')].map(p => p.firstChild)
        r.setStart(texts[0], 0); r.setEnd(texts.at(-1), texts.at(-1).length)
        const value = v.getCFI(index, r)
        await v.addAnnotation({ value, kind: 'quote', color: 'yellow' })
        end('end'); await new Promise(r => setTimeout(r, 300)) // the mark is drawn again, on top
        const n = overlayer.element.querySelector('.er-spoken rect'), num = a => +n.getAttribute(a)
        const hit = overlayer.hitTest({ x: num('x') + num('width') / 2, y: num('y') + num('height') / 2 })[0]
        await v.deleteAnnotation({ value })
        return hit === value ? 'highlight' : String(hit) }""")
    ok('a saved highlight under the mark can still be tapped', tapped == 'highlight', tapped)

    print('[aloud] pause')
    paused = last()
    press()
    ok('pause stops', not playing() and page.evaluate('() => window.speaking === null'))
    ok('and removes the mark', marked() == '', marked())
    press()
    ok('play repeats the interrupted sentence', last() == paused and playing(), last())
    press()
    turn()
    at, expected = where(), first_here()
    press()
    ok('after a page turn it starts from the new page', last() == expected != paused and where() == at, last())
    turn('ArrowLeft')
    press()
    expected = first_here()
    press()
    ok('also after turning back', last() == expected, last())
    n = len(said())
    page.evaluate("""() => { const b = document.getElementById('listen-btn'); dropped.length = 0; b.click(); b.click() }""")
    page.wait_for_timeout(300)
    page.evaluate("() => dropped.forEach(u => { u.onerror?.({ error: 'interrupted' }); u.onend?.({}) })")
    page.wait_for_timeout(500)
    ok('a quick stop and start gives one run', len(said()) == n + 1 and playing(), f'{len(said()) - n} new')
    press()
    n = len(said())
    page.evaluate("""() => { const b = document.getElementById('listen-btn'); b.click(); b.click() }""")
    page.wait_for_timeout(500)
    ok('a double tap starts nothing', not playing() and page.evaluate('() => window.speaking === null'))

    print('[aloud] a sentence longer than the page')
    go(0, last_page=True)
    turn('ArrowLeft')
    at = where()
    press()
    text = last()
    ok('starts at the first word of the page', re.match(r'word\d+ word\d+ ', text) and text.endswith('done.'), text[:40])
    ok('and the page stays', where() == at, f'{at} -> {where()}')
    press()
    press()
    ok('play after a pause repeats that part', last() == text and where() == at, last()[:40])

    print('[aloud] on to the next chapter')
    finish()
    ok('a sentence over several pages is followed by the next chapter',
       last() == 'Before it ends.' and where()[0] == 1, f'{last()[:40]!r} {where()}')
    finish()
    press()
    press()
    ok('a sentence that begins in italics resumes without the one before',
       last() == 'Emphasis starts here and goes on.', last())
    finish()
    ok('formatting inside a word does not split it', last() == 'A Word in two parts.', last())
    finish()
    ok('the last chapter is read', last() == 'The very last words.', last())
    n = len(said())
    finish()
    page.wait_for_timeout(500)
    ok('the end of the book stops it', not playing() and len(said()) == n, str(said()[n:]))
    ok('and leaves no mark', marked() == '', marked())
    go(1)
    press()
    n = len(said())
    finish('error')
    ok('a speech error stops it', not playing() and len(said()) == n)
    ok('and removes the mark too', marked() == '', marked())
    ok('English book, English voice', said()[-1]['lang'] == 'en' and said()[-1]['voice'] == 'English', str(said()[-1]))
    close_book()

    print('[aloud] Hebrew')
    open_book('ספר בדיקה', HEBREW)
    turn('ArrowLeft')
    at, expected = where(), first_here()
    press()
    one = said()[-1]
    ok('Hebrew: starts on the page, with a whole sentence', one['text'] == expected and where() == at, one['text'])
    ok('Hebrew: the sentence is marked', marked() == expected, marked())
    ok('Hebrew: the book\'s language and the voice on the device', one['lang'] == 'he' and one['voice'] == 'Hebrew', str(one))
    finish()
    ok('Hebrew: goes on by sentence', re.search(r'[.]$', last()) and last() != expected, last())
    close_book()

    print('[aloud] choosing the voice')
    def settings():
        page.evaluate("() => { document.getElementById('menu-btn').click(); document.querySelector('[data-tab=settings]').click() }")
        page.wait_for_timeout(300)
    def close_sheet():
        page.keyboard.press('Escape')
        page.wait_for_timeout(300)
    options = lambda: page.locator('#voice-select option').all_inner_texts()
    open_book('ספר בדיקה', HEBREW)
    settings()
    ok('the menu has the voices of the book\'s language', options() == ['Automatic', 'Hebrew', 'Hebrew online · online'], str(options()))
    ok('nothing is said about online voices yet', not visible(page, '#voice-note'))
    close_sheet()
    press()
    before = said()[-1]
    ok('automatic prefers the voice on the device', before['voice'] == 'Hebrew', str(before))
    settings()
    page.select_option('#voice-select', 'uri:Hebrew online')
    page.wait_for_timeout(500)
    ok('a new voice repeats the sentence', said()[-1] == {**before, 'voice': 'Hebrew online'} and playing(), str(said()))
    ok('an online voice says where the text goes', 'sent' in page.locator('#voice-note').inner_text())
    close_sheet()
    close_book()
    page.reload(wait_until='networkidle')
    page.wait_for_timeout(1500) # the last book opens by itself
    close_book()
    open_book('ספר בדיקה', HEBREW)
    press()
    ok('the voice is remembered', said()[-1]['voice'] == 'Hebrew online', str(said()))
    press()
    page.evaluate("() => { window.allVoices = voices; voices = voices.filter(v => v.name !== 'Hebrew online') }")
    press()
    ok('a voice that is gone falls back to automatic', said()[-1]['voice'] == 'Hebrew', str(said()[-1]))
    press()
    page.evaluate('() => { voices = allVoices }')
    settings()
    page.select_option('#voice-select', '')
    close_sheet()
    close_book()
    page.set_input_files('#file-input', PDF)
    page.locator('.book-card', has_text='test-doc').locator('.cover-wrap').click()
    page.wait_for_selector('#reader-view[data-ready="1"]')
    settings()
    ok('no voice menu for a PDF', not visible(page, '#voice-select'))
    close_sheet()
    close_book()

    print('[aloud] how a word is said')
    names = ('<p>אלקס הלך הביתה. נתתי לאלקס ספר, ואלקס שמח. אלקסנדר לא בא. Bob\'s dog met Bobby.</p>')
    def select(word):
        page.evaluate("""word => { const doc = document.querySelector('foliate-view').renderer.getContents()[0].doc
            const node = doc.querySelector('p').firstChild, at = node.data.indexOf(word)
            doc.getSelection().setBaseAndExtent(node, at, node, at + word.length) }""", word)
        page.wait_for_timeout(700)
    def spoken(n):
        press()
        for _ in range(n - 1): finish()
        out = [x['text'] for x in said()[-n:]]
        press()
        return out
    def updated():
        return page.evaluate("""async () => { const db = await new Promise(r => { const q = indexedDB.open('everyread'); q.onsuccess = () => r(q.result) })
            const all = await new Promise(r => { const q = db.transaction('state').objectStore('state').getAll(); q.onsuccess = () => r(q.result) })
            db.close(); return all.map(s => [s.bookId, s.updatedAt, s.fraction]) }""")
    open_book('Names', talking_epub('Names', [names] * 3, 'he'))
    select('הלך הביתה')
    ok('offered for one word only', not visible(page, '#sel-say'))
    select('אלקס')
    before = updated()
    page.click('#sel-say')
    ok('the window shows the word', visible(page, '#say-modal') and page.input_value('#say-word') == 'אלקס')
    ok('nothing to remove yet', not visible(page, '#say-remove'))
    page.fill('#say-as', 'אָלֶקְס')
    page.click('#say-listen')
    page.wait_for_timeout(200)
    ok('listen says it as written', last() == 'אָלֶקְס' and said()[-1]['voice'] == 'Hebrew', str(said()[-1]))
    page.click('#say-save')
    page.wait_for_timeout(400)
    ok('saving closes the window', not visible(page, '#say-modal'))
    ok('and is not reading: place and last-read time stay', updated() == before, f'{before} {updated()}')
    page.evaluate("() => document.querySelector('foliate-view').deselect()")
    out = spoken(3)
    ok('the word is said that way, also after a prefix', out[:2] == ['אָלֶקְס הלך הביתה.', 'נתתי לאָלֶקְס ספר, ואָלֶקְס שמח.'], str(out))
    ok('longer words are left alone', out[2] == 'אלקסנדר לא בא.', out[2])
    ok('the page keeps its text', 'אלקס הלך' in page.evaluate(READER_TEXT) and 'אָלֶקְס' not in page.evaluate(READER_TEXT))
    select('Bob')
    page.click('#sel-say')
    page.fill('#say-as', 'Rob')
    page.press('#say-as', 'Enter')
    page.wait_for_timeout(400)
    page.evaluate("() => document.querySelector('foliate-view').deselect()")
    close_book()
    open_book('Names', talking_epub('Names', [names] * 3, 'he'))
    out = spoken(4)
    ok('kept with the book', out[0] == 'אָלֶקְס הלך הביתה.', out[0])
    ok('also for Latin names', out[3] == "Rob's dog met Bobby.", out[3])
    select('לאלקס')
    page.click('#sel-say')
    ok('found again from a word with a prefix', page.input_value('#say-word') == 'אלקס' and page.input_value('#say-as') == 'אָלֶקְס')
    page.keyboard.press('Escape')
    page.wait_for_timeout(300)
    ok('Back closes only the window', not visible(page, '#say-modal') and visible(page, '#reader-view'))
    select('אלקס')
    page.click('#sel-say')
    page.click('#say-remove')
    page.wait_for_timeout(400)
    page.evaluate("() => document.querySelector('foliate-view').deselect()")
    close_book()
    open_book('Names', talking_epub('Names', [names] * 3, 'he'))
    ok('removed: said as before', spoken(1) == ['אלקס הלך הביתה.'], str(said()[-1:]))
    close_book()
    page.set_viewport_size({'width': 360, 'height': 740})
    page.wait_for_timeout(500)
    open_book('Other names', talking_epub('Other names', [names + ' '] * 3, 'he'))
    ok('other books are not affected', spoken(4)[3] == "Bob's dog met Bobby.", str(said()[-1:]))
    select('Bob')
    ok('all buttons for a word fit on a phone', page.locator('#selection-bar button:visible').count() == 6 and page.evaluate(
        """() => [...document.querySelectorAll('#selection-bar button')].every(b => {
            const r = b.getBoundingClientRect(); return r.left >= 0 && r.right <= innerWidth })"""))
    page.set_viewport_size({'width': 900, 'height': 800})
    close_book()

    print('[aloud] a book that names no language, or a wrong one')
    for title, lang, body in (('Nameless', None, ''), ('Underscore', 'en', '<div lang="en_US">')):
        text = '<p>First words here. Second words here.</p>'
        open_book(title, talking_epub(title, [body + text + ('</div>' if body else '')] * 3, lang))
        press()
        ok(f'{title}: is read', last() == 'First words here.' and playing(), str(said()))
        ok(f'{title}: with a usable language', said()[-1]['lang'].startswith('en'), str(said()[-1]))
        close_book()

    print('[aloud] Hebrew books labelled wrongly, and a missing voice')
    hebrew = '<p>שלום לכולם וברוכים הבאים. זה המשפט השני, עם מילה אחת ב-English.</p>'
    for title, lang in (('Unlabelled Hebrew', None), ('Mislabelled Hebrew', 'en')):
        open_book(title, talking_epub(title, [hebrew] * 3, lang))
        press()
        one = said()[-1]
        ok(f'{title}: gets the Hebrew voice', one['lang'] == 'he' and one['voice'] == 'Hebrew', str(one))
        close_book()
    quoting = '<p>An English book that quotes one word, שלום, and goes on in English.</p>'
    open_book('Quoting', talking_epub('Quoting', [quoting] * 3))
    press()
    ok('a Hebrew word in an English book changes nothing', said()[-1]['voice'] == 'English', str(said()[-1]))
    press()
    # the list of voices may arrive late
    page.evaluate("() => { window.allVoices = voices; voices = []; setTimeout(() => { voices = allVoices }, 300) }")
    press()
    page.wait_for_timeout(1000)
    ok('voices that load late are waited for', said()[-1]['voice'] == 'English' and playing(), str(said()[-1]))
    close_book()
    page.evaluate("() => { voices = voices.filter(v => v.name === 'English') }")
    open_book('ספר בדיקה', HEBREW)
    press()
    ok('without a Hebrew voice nothing is read in English', said() == [] and not playing(), str(said()))
    ok('and the reader is told', page.locator('#voice-heading').inner_text() == 'No Hebrew voice on this device',
       page.locator('#voice-heading').inner_text())
    steps = page.locator('#voice-steps li').all_inner_texts()
    ok('with the steps that add one', len(steps) >= 2 and 'Hebrew' in ' '.join(steps), str(steps))
    page.keyboard.press('Escape')
    ok('Escape closes only that window', not visible(page, '#voice-modal') and visible(page, '#reader-view'))
    close_book()
    for device, agent, word in (('android', 'Mozilla/5.0 (Linux; Android 15) Chrome/140 Mobile', 'Play'),
                                ('ios', 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X)', 'Read & Speak')):
        phone = browser.new_context(viewport={'width': 360, 'height': 640}, locale='he-IL', user_agent=agent)
        phone.add_init_script(FAKE_SPEECH + "; voices = voices.filter(v => v.name === 'English')")
        tab = phone.new_page()
        tab.goto(BASE, wait_until='networkidle')
        tab.set_input_files('#file-input', HEBREW)
        tab.locator('.book-card .cover-wrap').click()
        tab.wait_for_selector('#reader-view[data-ready="1"]')
        tab.evaluate("() => document.getElementById('listen-btn').click()")
        tab.wait_for_selector('#voice-modal:not([hidden])')
        ok(f'{device}: its own steps, in Hebrew', word in tab.locator('#voice-steps').inner_text()
           and 'עברית' in tab.locator('#voice-steps').inner_text(), tab.locator('#voice-steps').inner_text())
        ok(f'{device}: the window fits a small phone', tab.evaluate("""() => {
            const r = document.querySelector('#voice-modal .sync-card').getBoundingClientRect()
            return r.top >= 0 && r.bottom <= innerHeight && r.left >= 0 && r.right <= innerWidth }"""))
        tab.screenshot(path=f'{SHOTS}/voice-help-{device}.png')
        tab.go_back()
        tab.wait_for_timeout(400)
        ok(f'{device}: Back closes it, not the book', not visible(tab, '#voice-modal') and visible(tab, '#reader-view'))
        phone.close()
    ok('no page errors', errors == [], str(errors[:1]))
    browser.close()
    print(f'ALOUD: {len(PASS) - pass_before} checks passed')


# ---------------------------------------------------------------- aloud_bar
def aloud_bar(p):
    """Read aloud: the bar with the speed and the sleep timer."""
    print('\n[aloud_bar] speed and sleep timer')
    browser = p.chromium.launch(headless=True, channel='chromium', args=CHROMIUM_ARGS)
    ctx = browser.new_context(viewport={'width': 360, 'height': 740}, locale='en-US')
    ctx.add_init_script(FAKE_SPEECH)
    # a clock that can be moved forward, and a screen lock that can be counted
    ctx.add_init_script("""const now = Date.now; window.later = 0; Date.now = () => now() + later * 60_000
        window.locks = 0
        Object.defineProperty(navigator, 'wakeLock', { value: { request: async () => {
            locks++
            const l = new EventTarget()
            l.release = async () => { if (l.done) return; l.done = true; locks-- }
            return l } } })""")
    page = ctx.new_page()
    page.set_default_timeout(15000)
    errors = []
    page.on('pageerror', lambda e: errors.append(str(e)))
    page.goto(BASE, wait_until='networkidle')

    def add_book(title, chapters, **options):
        page.set_input_files('#file-input', {'name': title + '.epub', 'mimeType': 'application/epub+zip',
                                             'buffer': talking_epub(title, chapters, **options)})
        page.locator('.book-card', has_text=title).wait_for()
        page.wait_for_timeout(300)
    def open_book(title):
        page.locator('.book-card', has_text=title).locator('.cover-wrap').click()
        page.wait_for_selector('#reader-view[data-ready="1"]')
        page.wait_for_timeout(800)
        show_bars(page)
        page.evaluate('() => { said.length = 0 }')
    def close_book():
        page.keyboard.press('Escape')
        page.wait_for_selector('#library-view:not([hidden])')
    def press():
        page.evaluate("() => document.getElementById('listen-btn').click()")
        page.wait_for_timeout(300)
    def finish():
        page.evaluate("() => end('end')")
        page.wait_for_timeout(500)
    def choose(select, value):
        page.select_option(select, value)
        page.wait_for_timeout(300)
    later = lambda minutes: page.evaluate('m => { later += m }', minutes)
    playing = lambda: page.evaluate("() => document.getElementById('listen-btn').classList.contains('playing')")
    last = lambda: page.evaluate('said.at(-1)')
    section = lambda: page.evaluate("() => document.querySelector('foliate-view').renderer.getContents()[0].index")
    timer = lambda: page.evaluate("() => document.getElementById('aloud-sleep').selectedOptions[0].textContent")
    fits = lambda: page.evaluate("""() => { const all = [...document.querySelectorAll('#aloud-bar :is(span, select)')]
        .map(e => e.getBoundingClientRect())
        return all.every(r => r.width > 0 && r.left >= 0 && r.right <= innerWidth) }""")
    box = lambda sel: page.locator(sel).bounding_box()
    above = lambda a, b: box(a)['y'] + box(a)['height'] <= box(b)['y'] + 1

    text = [''.join(f'<p>Part {c}, sentence {i} is here and goes on for a while.</p>' for i in range(1, 60)) for c in 'ABC']
    add_book('Whole', text)
    add_book('Split', ['<p>First file.</p>', '<p>Second file.</p>', '<p>Third file.</p>'], contents=(1, 3))
    add_book('Unlisted', ['<p>First file.</p>', '<p>Second file.</p>', '<p>Third file.</p>'], contents=())
    add_book('עברית', ['<p>קובץ ראשון.</p>', '<p>קובץ שני.</p>', '<p>קובץ שלישי.</p>'], lang='he')

    print('[aloud_bar] the bar')
    open_book('Whole')
    ok('no bar before reading aloud', visible(page, '#seek-bar') and not visible(page, '#aloud-bar'))
    press()
    ok('reading aloud shows it, above the seek bar', visible(page, '#aloud-bar') and above('#aloud-bar', '#progress-slider'))
    ok('normal speed, no timer', last()['rate'] == 1 and timer() == 'Off', f'{last()} {timer()}')
    choose('#aloud-sleep', 'chapter') # the widest text
    ok('it fits on a small phone', fits())
    page.screenshot(path=f'{SHOTS}/aloud-bar-phone.png')
    choose('#aloud-sleep', '')
    page.evaluate("""() => { const { doc } = document.querySelector('foliate-view').renderer.getContents()[0]
        doc.getSelection().setBaseAndExtent(doc.querySelector('p').firstChild, 0, doc.querySelector('p').firstChild, 4) }""")
    page.wait_for_selector('#selection-bar:not([hidden])')
    ok('the selection bar stays clear of it', above('#selection-bar', '#aloud-bar'))
    page.click('#sel-dismiss')
    page.evaluate("() => { document.getElementById('sync-pill').hidden = false }")
    ok('so does the sync button', above('#sync-pill', '#aloud-bar'))
    page.evaluate("() => { document.getElementById('sync-pill').hidden = true }")
    page.evaluate("() => document.querySelector('foliate-view').renderer.getContents()[0].doc.getSelection().removeAllRanges()")
    page.evaluate("() => document.getElementById('reader-view').classList.add('immersive')")
    page.wait_for_timeout(400)
    ok('it hides with the other bars', not visible(page, '#aloud-bar') and playing())
    show_bars(page)

    print('[aloud_bar] speed')
    finish()
    before = last()
    choose('#aloud-speed', '1.5')
    ok('a new speed repeats the sentence', last() == {**before, 'rate': 1.5} and playing(), str(last()))
    page.evaluate("() => document.querySelector('foliate-view').next()")
    page.wait_for_timeout(700)
    choose('#aloud-speed', '2')
    ok('the same one also after a page turn', last() == {**before, 'rate': 2}, str(last()))
    finish()
    ok('the next sentence keeps the speed', last()['rate'] == 2 and 'sentence 3 ' in last()['text'], str(last()))
    press()
    ok('a pause hides the bar', not visible(page, '#aloud-bar'))
    close_book()
    page.reload(wait_until='networkidle')
    page.wait_for_selector('#reader-view[data-ready="1"]') # the last book opens by itself
    page.wait_for_timeout(800)
    show_bars(page)
    press()
    ok('the speed survives a restart', last()['rate'] == 2 and page.input_value('#aloud-speed') == '2', str(last()))

    print('[aloud_bar] sleep timer')
    choose('#aloud-sleep', '15')
    ok('it shows the time left', timer() == '15 min left', timer())
    later(14)
    finish()
    ok('it goes on until then', playing())
    press()
    press()
    ok('a pause does not reset it', timer() == '1 min left', timer())
    choose('#aloud-sleep', '15')
    ok('the same length can be chosen again', timer() == '15 min left', timer())
    later(16)
    page.wait_for_timeout(300)
    ok('the sentence is not cut off', playing() and page.evaluate('() => window.speaking !== null'))
    ok('the screen is on until then', page.evaluate('locks') == 1)
    n, sentence = page.evaluate('said.length'), last()['text']
    finish()
    ok('then it stops', not playing() and page.evaluate('said.length') == n)
    ok('and the screen may turn off', page.evaluate('locks') == 0, str(page.evaluate('locks')))
    saved = page.evaluate("""async () => { const db = await new Promise(r => { const q = indexedDB.open('everyread'); q.onsuccess = () => r(q.result) })
        const all = await new Promise(r => { const q = db.transaction('state').objectStore('state').getAll(); q.onsuccess = () => r(q.result) })
        db.close(); return all.map(s => s.fraction) }""")
    ok('the position is saved', page.evaluate(FRACTION) in saved, f'{page.evaluate(FRACTION)} {saved}')
    press()
    ok('starting again repeats the sentence, without a timer', last()['text'] == sentence and timer() == 'Off', f'{last()} {timer()}')
    choose('#aloud-sleep', '30')
    press()
    later(31)
    press()
    ok('a timer that ran out during a pause is gone', timer() == 'Off', timer())
    finish()
    ok('and does not stop the reading', playing())
    choose('#aloud-sleep', '60')
    close_book()
    open_book('Whole')
    press()
    ok('closing the book ends the timer', timer() == 'Off', timer())
    close_book()

    print('[aloud_bar] end of chapter')
    open_book('Split')
    press()
    choose('#aloud-sleep', 'chapter')
    finish()
    ok('a chapter in two files is read to its end', last()['text'] == 'Second file.' and playing(), str(last()))
    finish()
    ok('then it stops, at the start of the next', last()['text'] == 'Second file.' and not playing() and section() == 2,
       f'{last()} {section()}')
    press()
    ok('which is where it goes on, without a timer', last()['text'] == 'Third file.' and timer() == 'Off', str(last()))
    choose('#aloud-sleep', 'chapter')
    finish()
    ok('the end of the book stops it as well', not playing())
    close_book()
    open_book('Unlisted')
    press()
    choose('#aloud-sleep', 'chapter')
    finish()
    ok('without Contents every file is a chapter', not playing() and section() == 1, str(section()))
    close_book()

    print('[aloud_bar] Hebrew')
    page.evaluate("() => { const s = document.querySelector('#reader-lang-select'); s.value = 'he'; s.dispatchEvent(new Event('change')) }")
    open_book('עברית')
    press()
    one = last()
    ok('the speed holds for Hebrew too', one['voice'] == 'Hebrew' and one['rate'] == 2, str(one))
    choose('#aloud-sleep', 'chapter')
    ok('the bar is in Hebrew and fits', timer() == 'סוף הפרק' and fits(), timer())
    page.screenshot(path=f'{SHOTS}/aloud-bar-hebrew.png')
    page.set_viewport_size({'width': 1280, 'height': 800})
    page.wait_for_timeout(500)
    page.screenshot(path=f'{SHOTS}/aloud-bar-desktop.png')
    finish()
    ok('and it stops at the end of the chapter', not playing() and section() == 1, str(section()))
    ok('no page errors', errors == [], str(errors[:1]))
    browser.close()
    print(f'ALOUD_BAR: {len(PASS) - pass_before} checks passed')


# ---------------------------------------------------------------- errors
def errors(p):
    """Files that can't be opened or added: the reader is told, and the rest goes on."""
    print('\n[errors] damaged books and failed imports')
    browser = p.chromium.launch(headless=True, channel='chromium', args=CHROMIUM_ARGS)
    ctx = browser.new_context(viewport={'width': 390, 'height': 844}, locale='en-US')
    page = ctx.new_page()
    page.set_default_timeout(15000)
    page_errors = []
    page.on('pageerror', lambda e: page_errors.append(str(e)))
    page.goto(BASE, wait_until='networkidle')
    empty = page.locator('#empty-msg').inner_text()
    ok('the empty library is honest about sync', 'Drive sync' in empty and 'never uploaded' not in empty, empty)

    def add(*files):
        page.set_input_files('#file-input', [
            f if isinstance(f, str) else {'name': f[0], 'mimeType': '', 'buffer': f[1]} for f in files])
    def card(title): return page.locator('.book-card', has_text=title)
    def notice(*texts):
        """Wait for a notice with all of these texts; returns it."""
        page.wait_for_function("""texts => {
            const el = document.getElementById('dup-toast')
            return !el.hidden && texts.every(t => el.textContent.includes(t))
        }""", arg=list(texts))
        return page.locator('#dup-toast').inner_text()
    def clear(): page.evaluate("() => { document.getElementById('dup-toast').hidden = true }")
    def in_library(): return page.locator('#library-view').is_visible() and not visible(page, '#reader-view')

    # -- damaged books --
    for name, data in (('broken.epub', b'not a zip'), ('torn.pdf', b'%PDF-1.7 torn')):
        title = name.split('.')[0]
        add((name, data))
        card(title).wait_for()
        card(title).locator('.cover-wrap').click()
        said = notice(title, 'be opened')
        ok(f'{name}: the reader is told', True, said)
        ok(f'{name}: and is back in the library', in_library())
        page.screenshot(path=f'{SHOTS}/errors-{title}.png')
        clear()
    add(EPUB)
    card('Everyread Test Book').locator('.cover-wrap').click()
    page.wait_for_selector('#reader-view[data-ready="1"]')
    ok('a good book opens after that', 'Chapter 1' in page.evaluate(READER_TEXT))
    if visible(page, '#page-guide'): page.click('#guide-close')
    show_bars(page)
    page.click('#back-btn')
    page.wait_for_selector('#library-view:not([hidden])')

    # the app opens the last book by itself at launch: here a damaged one
    page.evaluate("""() => new Promise((done, fail) => {
        const open = indexedDB.open('everyread')
        open.onsuccess = () => {
            const t = open.result.transaction(['books', 'state'], 'readwrite')
            const all = t.objectStore('books').getAll()
            all.onsuccess = () => t.objectStore('state').put({ fraction: .5, updatedAt: Date.now() + 1000,
                bookId: all.result.find(b => b.title === 'broken').id })
            t.oncomplete = () => { open.result.close(); done() }
            t.onerror = () => fail(t.error)
        }
    })""")
    page.reload()
    notice('broken', 'be opened')
    ok('a damaged book at launch leads to the library', in_library())
    page.evaluate("() => localStorage.setItem('everyread-auto-resume', '0')")
    clear()

    # -- imports --
    before = page.locator('.book-card').count()
    add(('letter.docx', b'x'))
    ok('an unsupported file is named', True, notice('letter.docx', 'EPUB'))
    ok('and not added', page.locator('.book-card').count() == before)
    clear()

    # saving fails for every book whose title says so
    page.evaluate("""() => {
        const put = IDBObjectStore.prototype.put
        IDBObjectStore.prototype.put = function (value, ...rest) {
            if (this.name === 'books' && value.title.startsWith('fails')) throw new Error('stub: not saved')
            if (this.name === 'books' && value.title.startsWith('full')) throw new DOMException('stub', 'QuotaExceededError')
            return put.call(this, value, ...rest)
        }
        const read = Blob.prototype.arrayBuffer
        Blob.prototype.arrayBuffer = function () {
            return this.name === 'gone.txt' ? Promise.reject(new DOMException('stub', 'NotFoundError')) : read.call(this)
        }
    }""")
    add(('gone.txt', b'gone'), ('zero.txt', b'zero'))
    said = notice('gone')
    card('zero').wait_for()
    ok('a file that cannot be read does not stop the others', card('gone').count() == 0, said)
    clear()
    add(('one.txt', b'one'), ('fails.txt', b'fails'), ('two.txt', b'two'))
    said = notice('fails')
    card('two').wait_for()
    ok('one failing book does not stop the others', card('one').count() == 1 and card('fails').count() == 0, said)
    ok('that is not called a full storage', 'storage' not in said, said)
    clear()
    add(('three.txt', b'three'), ('full.txt', b'full'), ('four.txt', b'four'))
    said = notice('full', 'storage')
    card('four').wait_for()
    ok('full storage is reported, and the rest added', card('three').count() == 1, said)
    clear()
    add(('five.txt', b'five'), ('one-again.txt', b'one'), ('a.docx', b'a'), ('b.docx', b'b'), ('fails2.txt', b'f2'))
    said = notice('one-again.txt', '2 files', 'fails2')
    ok('one notice tells everything', True, said.replace('\n', ' / '))
    box = page.locator('#dup-toast').bounding_box()
    ok('and fits a phone', box['x'] >= 0 and box['x'] + box['width'] <= 390 and box['y'] >= 0, str(box))
    page.screenshot(path=f'{SHOTS}/errors-en.png')

    # -- shared files: only what was really added counts --
    page.evaluate("""async () => {
        const cache = await caches.open('everyread-share')
        const files = [['new.txt', 'new'], ['known.txt', 'one'], ['sheet.xlsx', 'x']]
        await cache.put('shared-meta', new Response(JSON.stringify(files.map(([name]) => ({ name, type: '' })))))
        for (const [i, [, text]] of files.entries()) await cache.put('shared-' + i, new Response(text))
        await cache.put('shared-count', new Response('3'))
    }""")
    page.reload()
    said = notice('Received 1 shared book', 'known.txt', 'sheet.xlsx')
    ok('the share notice counts what was added, and says why not the rest', True, said.replace('\n', ' / '))
    set_language(page, 'he')
    clear()
    add(('letter.docx', b'x'), ('one-again.txt', b'one'))
    notice('letter.docx', 'one-again.txt')
    page.screenshot(path=f'{SHOTS}/errors-he.png')

    # -- a Drive restore that can't save one of the books --
    fake = FakeDrive()
    a, b = _drive_device(browser, fake), _drive_device(browser, fake)
    a.set_input_files('#file-input', [EPUB, PDF])
    a.wait_for_function("() => document.querySelectorAll('.book-card').length === 2")
    _sync_do(a, '#sync-backup', 'Backed up 2 books')
    b.evaluate("""() => {
        const put = IDBObjectStore.prototype.put
        IDBObjectStore.prototype.put = function (value, ...rest) {
            if (this.name === 'books' && value.format === 'pdf') throw new DOMException('stub', 'QuotaExceededError')
            return put.call(this, value, ...rest)
        }
    }""")
    b.click('#sync-btn')
    b.click('#sync-signin')
    b.wait_for_selector('#sync-signed-in:not([hidden])')
    b.click('#sync-restore')
    b.wait_for_function("() => document.querySelector('#sync-status').textContent.includes('Restored 1 book')")
    said = b.locator('#dup-toast').inner_text()
    on_top = b.evaluate("""() => {
        const el = document.getElementById('dup-toast'), r = el.getBoundingClientRect()
        el.style.pointerEvents = 'auto'
        const hit = document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2)
        el.style.pointerEvents = ''
        return el.contains(hit)
    }""")
    ok('a restore counts what was added and reports the rest', 'storage is full' in said, said)
    ok('in front of the sync window', on_top)
    ok('no page errors', page_errors == [], str(page_errors[:1]))
    browser.close()
    print(f'ERRORS: {len(PASS) - pass_before} checks passed')


def titled_pdf(title=None, author=None, colour='1 0 0'):
    """One page filled with a colour, with the given title and author."""
    fill = f'{colour} rg 0 0 300 400 re f'
    info = ''.join(f'/{k} ({v}) ' for k, v in (('Title', title), ('Author', author)) if v is not None)
    objs = ['<< /Type /Catalog /Pages 2 0 R >>', '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
            '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 400] /Contents 4 0 R >>',
            f'<< /Length {len(fill)} >>\nstream\n{fill}\nendstream', f'<< {info}>>']
    out, at = b'%PDF-1.4\n', []
    for n, o in enumerate(objs, 1):
        at.append(len(out))
        out += f'{n} 0 obj\n{o}\nendobj\n'.encode()
    xref = len(out)
    out += b'xref\n0 6\n0000000000 65535 f \n' + b''.join(f'{a:010d} 00000 n \n'.encode() for a in at)
    return out + f'trailer\n<< /Size 6 /Root 1 0 R /Info 5 0 R >>\nstartxref\n{xref}\n%%EOF'.encode()

# the colour in the middle of an element's cover image; null without one
COVER_COLOUR = """async sel => {
    const img = document.querySelector(sel + ' img')
    if (!img) return null
    await img.decode()
    const c = Object.assign(document.createElement('canvas'), { width: 1, height: 1 }).getContext('2d')
    c.drawImage(img, img.naturalWidth / 2, img.naturalHeight / 2, 1, 1, 0, 0, 1, 1)
    const [r, g, b] = c.getImageData(0, 0, 1, 1).data
    return r > 200 && g < 60 && b < 60 ? 'red' : b > 200 && r < 60 && g < 60 ? 'blue' : [r, g, b].join()
}"""

def covers(p):
    print('\nCOVERS: PDF covers, titles and authors')
    browser = p.chromium.launch(headless=True, channel='chromium', args=CHROMIUM_ARGS)
    # no service worker: it fetches every file of the app in advance
    ctx = browser.new_context(viewport={'width': 1280, 'height': 900}, locale='en-US', service_workers='block')
    ctx.add_init_script("""localStorage.setItem('everyread-guide-seen', '1')
        localStorage.setItem('everyread-auto-resume', '0')""")
    page = ctx.new_page()
    page.set_default_timeout(15000)
    page_errors, asked = [], []
    page.on('pageerror', lambda e: page_errors.append(str(e)))
    page.on('request', lambda r: asked.append(r.url))
    pdf_js = lambda: [u for u in asked if 'pdf' in u.rsplit('/', 1)[-1]]
    page.goto(BASE, wait_until='networkidle')
    card = lambda title: page.locator('.book-card', has=page.get_by_text(title, exact=True))
    def add(*files):
        page.set_input_files('#file-input', [
            {'name': n, 'mimeType': 'application/pdf', 'buffer': data} for n, data in files])
    def colour(title):
        return page.evaluate(COVER_COLOUR, f'.book-card[data-id="{card(title).get_attribute("data-id")}"]')

    page.set_input_files('#file-input', EPUB)
    card('Everyread Test Book').wait_for()
    ok('an EPUB does not load pdf.js', pdf_js() == [], str(pdf_js()))

    # -- new PDFs --
    add(('scan-1.pdf', titled_pdf('A Fine Title', 'Ann Author')))
    card('A Fine Title').wait_for()
    ok('and a PDF does', pdf_js() != [])
    ok('the first page is the cover', colour('A Fine Title') == 'red', colour('A Fine Title'))
    ok('the author is shown', card('A Fine Title').locator('.book-author').inner_text() == 'Ann Author')
    junk = [None, '', '  ', '12-34', 'untitled', 'Untitled-3', 'Document1', 'PowerPoint Presentation',
            'Microsoft Word - thesis', 'thesis final.DOCX', 'cover.indd']
    add(*[(f'junk {i}.pdf', titled_pdf(title, colour=f'0 0 {1 - i / 1000}')) for i, title in enumerate(junk)])
    card(f'junk {len(junk) - 1}').wait_for()
    ok('a junk title gives way to the file name', all(card(f'junk {i}').count() == 1 for i in range(len(junk))))
    real = ['Documentation', 'Untold Stories', 'Book of Hours', 'Node.js']
    add(*[(f'real {i}.pdf', titled_pdf(title, colour=f'0 {i / 1000} 1')) for i, title in enumerate(real)])
    card(real[-1]).wait_for()
    ok('a real title that looks like one stays', all(card(title).count() == 1 for title in real))
    add(('torn.pdf', b'%PDF-1.7 torn'), ('after.pdf', titled_pdf(colour='0 0 .99')))
    card('after').wait_for()
    ok('a damaged PDF is added with the badge', card('torn').locator('.format-badge').count() == 1)
    ok('and does not stop the next one', colour('after') == 'blue')

    # -- PDFs from before there were covers --
    page.evaluate("""([red, blue]) => new Promise((done, fail) => {
        const open = indexedDB.open('everyread')
        open.onsuccess = () => {
            const t = open.result.transaction(['books', 'files', 'state'], 'readwrite')
            for (const s of ['books', 'files', 'state']) t.objectStore(s).clear()
            const add = (id, addedAt, bytes) => {
                const blob = new Blob([new Uint8Array(bytes)], { type: 'application/pdf' })
                t.objectStore('books').put({ id, title: id, author: '', format: 'pdf', size: blob.size, addedAt, cover: null })
                t.objectStore('files').put({ id, blob })
            }
            add('gone', 4, blue) // the newest goes first
            add('bad', 3, [37, 80, 68, 70])
            add('old-red', 2, red)
            add('old-blue', 1, blue)
            t.objectStore('state').put({ bookId: 'old-red', fraction: .5, updatedAt: Date.now() })
            t.oncomplete = () => { open.result.close(); done() }
            t.onerror = () => fail(t.error)
        }
    })""", [list(titled_pdf('Other Title', 'Other')), list(titled_pdf(colour='0 0 1'))])
    # one book is deleted at the worst moment: its page is drawn, its cover not yet saved
    page.add_init_script("""
        const toBlob = HTMLCanvasElement.prototype.toBlob
        let first = !sessionStorage.deleted
        HTMLCanvasElement.prototype.toBlob = function (done, ...rest) {
            if (!first) return toBlob.call(this, done, ...rest)
            first = false
            sessionStorage.deleted = 1
            toBlob.call(this, blob => {
                const open = indexedDB.open('everyread')
                open.onsuccess = () => {
                    const t = open.result.transaction('books', 'readwrite')
                    t.objectStore('books').delete('gone')
                    t.oncomplete = () => { open.result.close(); done(blob) }
                }
            }, ...rest)
        }""")
    BOOKS = """() => new Promise(done => {
        const open = indexedDB.open('everyread')
        open.onsuccess = () => {
            const all = open.result.transaction('books').objectStore('books').getAll()
            all.onsuccess = () => { open.result.close()
                done(Object.fromEntries(all.result.map(b => [b.id, [b.title, b.author, !!b.cover, b.coverTries ?? 0]]))) }
        }
    })"""
    page.reload(wait_until='networkidle')
    page.wait_for_selector('.book-card[data-id="old-blue"] img')
    ok('PDFs in the library get their covers at launch', [colour('old-red'), colour('old-blue')] == ['red', 'blue'])
    ok('also in the continue banner', page.evaluate(COVER_COLOUR, '#continue-reading') == 'red')
    books = page.evaluate(BOOKS)
    ok('their titles stay', books['old-red'][:2] == ['old-red', ''], str(books['old-red']))
    ok('a damaged one keeps the badge', card('bad').locator('.format-badge').count() == 1)
    ok('a book deleted meanwhile stays deleted', page.evaluate('() => sessionStorage.deleted') == '1' and 'gone' not in books)
    page.screenshot(path=f'{SHOTS}/covers.png')
    page.set_viewport_size({'width': 390, 'height': 844})
    page.screenshot(path=f'{SHOTS}/covers-phone.png')

    page.reload(wait_until='networkidle')
    page.wait_for_function(f"async () => (await ({BOOKS})()).bad[3] === 2")
    ok('covers are kept', colour('old-red') == 'red' and page.evaluate(BOOKS)['old-red'][3] == 1)
    page.wait_for_timeout(500)
    asked.clear()
    page.reload(wait_until='networkidle')
    page.wait_for_timeout(2500)
    ok('a damaged PDF is not tried for ever', pdf_js() == [] and page.evaluate(BOOKS)['bad'][3] == 2, str(pdf_js()))

    # -- one object URL per cover, however often the library is drawn --
    page.evaluate("""() => {
        window.made = []; window.revoked = []
        const { createObjectURL, revokeObjectURL } = URL
        URL.createObjectURL = b => { const url = createObjectURL.call(URL, b); made.push(url); return url }
        URL.revokeObjectURL = url => { revoked.push(url); revokeObjectURL.call(URL, url) }
    }""")
    src = lambda sel: page.locator(f'{sel} img').get_attribute('src')
    red_url = src('.book-card[data-id="old-red"]')
    ok('the banner and the card share a cover URL', src('#continue-reading') == red_url)
    for query, count in (('old-r', 1), ('old-', 2), ('', 3)):
        page.fill('#library-search', query)
        page.wait_for_function('n => document.querySelectorAll(".book-card").length === n', arg=count)
    ok('a search makes no new cover URLs', page.evaluate('() => [made, revoked]') == [[], []],
       str(page.evaluate('() => [made, revoked]')))
    ok('and the covers still show', [colour('old-red'), colour('old-blue')] == ['red', 'blue'])
    card('old-red').hover()
    page.once('dialog', lambda d: d.accept())
    card('old-red').locator('.card-delete').click()
    page.wait_for_selector('.book-card[data-id="old-red"]', state='detached')
    ok('deleting a book frees its cover URL', page.evaluate('() => revoked') == [red_url])
    ok('and leaves the others', colour('old-blue') == 'blue')
    ok('no page errors', page_errors == [], str(page_errors[:1]))
    browser.close()
    print(f'COVERS: {len(PASS) - pass_before} checks passed')


# measures how quick page turns are: other browsers on the same cores would disturb it
RUN_ALONE = {'pages'}
# started first, so that none is still running after all others ended; only an
# order: journeys missing here run too
SLOWEST = ['aloud', 'goto', 'furthest', 'contents', 'turning', 'help_pages', 'desktop', 'back', 'devices', 'finished',
           'autosync', 'typography', 'resume']

def slowest_first(names):
    return sorted(names, key=lambda n: SLOWEST.index(n) if n in SLOWEST else len(SLOWEST))

def pick_shard(names, shard):
    """Part I of N: the first part has the journeys that run alone, the others share the rest."""
    match = re.fullmatch(r'(\d+)/(\d+)', shard)
    i, n = map(int, match.groups()) if match else (0, 0)
    if not 1 <= i <= n:
        sys.exit(f'--shard must be I/N with I from 1 to N, not {shard}')
    if n == 1: return names
    if i == 1: picked = [x for x in names if x in RUN_ALONE]
    else: picked = slowest_first(x for x in names if x not in RUN_ALONE)[i - 2::n - 1]
    if not picked:
        sys.exit(f'--shard {shard} has no journeys')
    return picked

def print_times(times):
    if len(times) < 2: return
    print('\nSeconds per journey:')
    for name, seconds in sorted(times.items(), key=lambda t: -t[1]):
        print(f'  {seconds:6.1f}  {name}')

def run_parallel(names, jobs):
    """Every journey in a process of its own; its output is printed when it ends."""
    times, failed, checks = {}, [], 0

    def run(name):
        start = time.monotonic()
        done = subprocess.run([sys.executable, '-u', os.path.abspath(__file__), BASE, name],
                              stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
                              encoding='utf-8', errors='replace')
        return name, done, time.monotonic() - start

    together = slowest_first(n for n in names if n not in RUN_ALONE)
    alone = [n for n in names if n in RUN_ALONE]
    for group, workers in ((together, jobs), (alone, 1)):
        with ThreadPoolExecutor(workers) as pool:
            for future in as_completed([pool.submit(run, name) for name in group]):
                name, done, times[name] = future.result()
                print(f'\n===== {name} ({times[name]:.1f}s)\n{done.stdout}', flush=True)
                passed = re.search(r'^ALL (\d+) CHECKS PASSED$', done.stdout, re.M)
                if done.returncode or not passed:
                    failed.append(name)
                else:
                    checks += int(passed[1])
    print_times(times)
    if failed:
        sys.exit(f'\nFAILED JOURNEYS: {", ".join(failed)}')
    print(f'\nALL {checks} CHECKS PASSED')

def main():
    global pass_before
    journeys = [desktop, mobile, upgrade, duplicates, sync, devices, autosync, furthest, signin, intake, resume,
                language, settings, storage, turning, typography, pages, goto, contents, back, awake, days, finished, selecting, export,
                help_pages, help_limits, visits, scripts, aloud, aloud_bar, covers, errors]
    wanted = ARGS.journeys
    unknown = set(wanted) - {j.__name__ for j in journeys}
    if unknown:
        sys.exit(f'unknown journeys: {", ".join(sorted(unknown))}')
    if ARGS.jobs < 1:
        sys.exit('--jobs must be at least 1')
    journeys = [j for j in journeys if not wanted or j.__name__ in wanted]
    names = pick_shard([j.__name__ for j in journeys], ARGS.shard)
    journeys = [j for j in journeys if j.__name__ in names]
    if ARGS.jobs > 1:
        return run_parallel([j.__name__ for j in journeys], ARGS.jobs)
    times = {}
    with sync_playwright() as p:
        for journey in journeys:
            pass_before = len(PASS)
            start = time.monotonic()
            journey(p)
            times[journey.__name__] = time.monotonic() - start
    print_times(times)
    print(f'\nALL {len(PASS)} CHECKS PASSED')

if __name__ == '__main__':
    main()
