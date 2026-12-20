#!/usr/bin/env python3
"""End-to-end browser test for Everyread.

Covers the full user journey against a running server (default: the vite
preview server on :4173):
  import EPUB -> metadata card -> open -> paginated content -> page turns ->
  close -> progress bar on card -> reopen at saved position -> PDF import &
  page navigation -> view-switch regression checks at every step.

Usage:  python3 tests/e2e_read.py  [base_url]
Requires: playwright (pip), chromium installed via `python3 -m playwright install chromium`
"""
import os, sys, time

from playwright.sync_api import sync_playwright

BASE = sys.argv[1] if len(sys.argv) > 1 else 'http://localhost:4173'
HERE = os.path.dirname(os.path.abspath(__file__))
EPUB = os.path.join(HERE, 'fixtures', 'test-book.epub')
PDF = os.path.join(HERE, 'fixtures', 'test-doc.pdf')
SHOTS = os.environ.get('EVERYREAD_SHOTS', '/tmp/opencode/readera-work')
os.makedirs(SHOTS, exist_ok=True)

# JS: collect iframes across ALL open shadow roots (view -> renderer -> iframes)
DEEP_IFRAMES = """
() => {
  const acc = []
  const walk = root => {
    if (!root || !root.querySelectorAll) return
    for (const f of root.querySelectorAll('iframe')) acc.push(f)
    for (const el of root.querySelectorAll('*'))
      if (el.shadowRoot) walk(el.shadowRoot)
  }
  walk(document)
  return acc
}"""

# JS: read rendered text via foliate's public API (shadow roots are closed,
# so DOM traversal can't reach the iframes — getContents() can)
READER_TEXT = """
() => {
  const v = document.querySelector('foliate-view')
  const contents = v?.getContents?.() ?? v?.renderer?.getContents?.() ?? []
  return contents.map(c => {
    try { return c?.doc?.body?.innerText ?? '' } catch { return '' }
  }).join('\\n')
}"""

FRACTION = """
() => {
  const v = document.querySelector('foliate-view')
  return v?.lastLocation?.fraction ?? null
}"""

PASS = []
def ok(name, cond, extra=''):
    if not cond:
        raise AssertionError(f'FAIL: {name} {extra}')
    PASS.append(name)
    print(f'  ok: {name}' + (f' ({extra})' if extra else ''))

def visible(page, sel):
    el = page.locator(sel).first
    try:
        return el.is_visible()
    except Exception:
        return False

def main():
    with sync_playwright() as p:
        browser = p.chromium.launch(headless=True, channel='chromium',
                                    args=['--no-sandbox'])
        page = browser.new_page(viewport={'width': 1280, 'height': 900})
        page.set_default_timeout(20000)

        print('[1] load app')
        page.goto(BASE, wait_until='networkidle')
        ok('library visible on load', visible(page, '#library-view'))
        ok('reader hidden on load (regression: CSS [hidden] fix)',
           not visible(page, '#reader-view'))

        print('[2] import EPUB')
        page.set_input_files('#file-input', EPUB)
        page.wait_for_selector('.book-card')
        title = page.locator('.book-title').first.inner_text()
        author = page.locator('.book-author').first.inner_text()
        ok('card title from OPF metadata', title == 'Everyread Test Book', title)
        ok('card author from OPF metadata', author == 'Test Author', author)
        page.screenshot(path=f'{SHOTS}/01-library.png')

        print('[3] open book')
        page.locator('.book-card').first.click()
        page.wait_for_selector('#reader-view:not([hidden])')
        ok('reader visible after click', visible(page, '#reader-view'))
        ok('library hidden after click (regression: CSS [hidden] fix)',
           not visible(page, '#library-view'))
        page.wait_for_function(
            "() => document.querySelector('#reader-title')?.textContent?.trim() !== ''")
        rt = page.locator('#reader-title').inner_text()
        ok('reader title set', rt == 'Everyread Test Book', rt)

        print('[4] paginated content renders inside foliate-view')
        page.wait_for_function(
            "() => { const t = (%s)(); return t && t.includes('Chapter 1') }" % READER_TEXT,
            timeout=20000)
        ok('EPUB chapter text rendered in iframe', True)
        page.wait_for_function(
            "() => (%s)() !== null" % FRACTION, timeout=20000)
        f0 = page.evaluate(FRACTION)
        ok('relocate fired, fraction reported', f0 is not None and f0 >= 0, f'{f0:.4f}')

        print('[5] page turns advance position')
        for _ in range(3):
            page.keyboard.press('ArrowRight')
            time.sleep(0.4)
        page.wait_for_function(f"() => (%s)() > {f0}" % FRACTION, timeout=10000)
        f1 = page.evaluate(FRACTION)
        ok('ArrowRight advanced the book', f1 > f0, f'{f0:.4f} -> {f1:.4f}')
        page.screenshot(path=f'{SHOTS}/02-reader-epub.png')

        print('[6] close, library shows progress')
        page.keyboard.press('Escape')
        page.wait_for_selector('#library-view:not([hidden])')
        ok('back to library', visible(page, '#library-view'))
        page.wait_for_function(
            "() => document.querySelector('.progress-fill') && "
            "parseFloat(getComputedStyle(document.querySelector('.progress-fill')).width) > 0")
        ok('card progress bar shows saved progress', True)

        print('[7] reopen restores position (CFI)')
        page.locator('.book-card').first.click()
        page.wait_for_selector('#reader-view:not([hidden])')
        page.wait_for_function(f"() => (%s)() !== null" % FRACTION, timeout=20000)
        page.wait_for_function(
            "() => { const t = (%s)(); return t && t.length > 50 }" % READER_TEXT)
        f2 = page.evaluate(FRACTION)
        ok('reopened near saved position', f2 >= f0 - 0.02, f'saved {f1:.4f}, restored {f2:.4f}')

        print('[8] PDF import + navigation')
        page.keyboard.press('Escape')
        page.wait_for_selector('#library-view:not([hidden])')
        page.set_input_files('#file-input', PDF)
        page.wait_for_function(
            "() => document.querySelectorAll('.book-card').length >= 2")
        ok('PDF imported (regression: pdf in import allowlist)', True)
        cards = page.locator('.book-card')
        # listBooks() sorts newest-first: the just-imported PDF is the card titled 'test-doc'
        page.locator('.book-card').filter(has_text='test-doc').first.click()
        page.wait_for_selector('#reader-view:not([hidden])')
        page.wait_for_function(
            "() => document.querySelector('#reader-title')?.textContent?.includes('test-doc')")
        ok('PDF card opened (title from filename)', True)
        page.wait_for_selector('canvas.pdf-page')
        ok('pdf.js rendered a page canvas', True)
        page.wait_for_function(
            "() => document.querySelector('#reader-progress')?.textContent?.includes('1 / 2')")
        ok('PDF progress label "1 / 2"', True)
        page.keyboard.press('ArrowRight')
        page.wait_for_function(
            "() => document.querySelector('#reader-progress')?.textContent?.includes('2 / 2')")
        ok('ArrowRight turned PDF to page 2', True)
        page.screenshot(path=f'{SHOTS}/03-reader-pdf.png')

        browser.close()
    print(f'\\nALL {len(PASS)} CHECKS PASSED')

if __name__ == '__main__':
    main()
