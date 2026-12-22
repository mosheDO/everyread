#!/usr/bin/env python3
"""Build tiny, valid test books: EPUB 3 (with NCX fallback) + 2-page PDF."""
import zipfile, os

OUT_EPUB = os.path.join(os.path.dirname(__file__), 'fixtures', 'test-book.epub')
OUT_PDF = os.path.join(os.path.dirname(__file__), 'fixtures', 'test-doc.pdf')
os.makedirs(os.path.dirname(OUT_EPUB), exist_ok=True)

TITLE = 'Everyread Test Book'
AUTHOR = 'Test Author'

CHAPTER = """<?xml version="1.0" encoding="utf-8"?>
<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops">
<head><title>Chapter {n}</title>
<link rel="stylesheet" type="text/css" href="style.css"/></head>
<body>
<h1 id="ch{n}">Chapter {n}</h1>
{paragraphs}
</body></html>"""

PARA = ('<p>{sent} This is paragraph {i} of chapter {n} of the Everyread test book. '
        'It exists so that pagination, text selection, and progress tracking can be '
        'verified end to end by an automated browser test, and so a human can open '
        'the very same file and see real flowing text instead of a stub.</p>')

# chapter 1 gets a footnote reference (first page) + its footnote body,
# so the inline footnote-popup feature is covered by the e2e suite
FOOTNOTE_PARA = ('<p>The reference engine is foliate-js<sup><a epub:type="noteref" '
                 'href="#fn1" id="ref1">1</a></sup>, rendered inline by Everyread.</p>')
FOOTNOTE_ASIDE = ('<aside epub:type="footnote" id="fn1"><p>This footnote text is the '
                  'inline popup payload for the automated browser test.</p></aside>')

SENTENCES = [
    'The quick brown fox jumps over the lazy dog.',
    'Pack my box with five dozen liquor jugs.',
    'How vexingly quick daft zebras jump!',
    'Sphinx of black quartz, judge my vow.',
    'The five boxing wizards jump quickly.',
]

def chapter(n, count=12):
    paras = '\n'.join(PARA.format(sent=SENTENCES[i % len(SENTENCES)], i=i + 1, n=n)
                      for i in range(count))
    extra = (FOOTNOTE_PARA + '\n' + FOOTNOTE_ASIDE + '\n') if n == 1 else ''
    return CHAPTER.format(n=n, paragraphs=extra + paras)

chapters = [chapter(i) for i in range(1, 4)]

CONTAINER = """<?xml version="1.0" encoding="UTF-8"?>
<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">
  <rootfiles>
    <rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/>
  </rootfiles>
</container>"""

OPF = """<?xml version="1.0" encoding="utf-8"?>
<package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="bookid">
  <metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
    <dc:identifier id="bookid">urn:uuid:7d1e4a53-9a6c-4e2b-8f3a-everyreadtest</dc:identifier>
    <dc:title>{title}</dc:title>
    <dc:creator>{author}</dc:creator>
    <dc:language>en</dc:language>
    <meta property="dcterms:modified">2026-12-20T00:00:00Z</meta>
  </metadata>
  <manifest>
    <item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>
    <item id="ncx" href="toc.ncx" media-type="application/x-dtbncx+xml"/>
    <item id="css" href="style.css" media-type="text/css"/>
{manifest_items}
  </manifest>
  <spine toc="ncx">
{spine_items}
  </spine>
</package>"""

manifest_items = '\n'.join(
    f'    <item id="ch{i}" href="chapter{i}.xhtml" media-type="application/xhtml+xml"/>'
    for i in range(1, 4))
spine_items = '\n'.join(
    f'    <itemref idref="ch{i}"/>' for i in range(1, 4))

NAV = """<?xml version="1.0" encoding="utf-8"?>
<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops">
<head><title>Contents</title></head>
<body>
<nav epub:type="toc" id="toc">
<h1>Contents</h1>
<ol>
<li><a href="chapter1.xhtml">Chapter 1</a></li>
<li><a href="chapter2.xhtml">Chapter 2</a></li>
<li><a href="chapter3.xhtml">Chapter 3</a></li>
</ol>
</nav>
</body></html>"""

NCX = """<?xml version="1.0" encoding="utf-8"?>
<ncx xmlns="http://www.daisy.org/z3986/2005/ncx/" version="2005-1">
  <head>
    <meta name="dtb:uid" content="urn:uuid:7d1e4a53-9a6c-4e2b-8f3a-everyreadtest"/>
  </head>
  <docTitle><text>{title}</text></docTitle>
  <navMap>
{nav_points}
  </navMap>
</ncx>"""

nav_points = '\n'.join(f'''    <navPoint id="np{i}" playOrder="{i}">
      <navLabel><text>Chapter {i}</text></navLabel>
      <content src="chapter{i}.xhtml"/>
    </navPoint>''' for i in range(1, 4))

STYLE = 'body { font-family: Georgia, serif; line-height: 1.6; }\nh1 { color: #444; }'

with zipfile.ZipFile(OUT_EPUB, 'w') as z:
    # mimetype MUST be first and stored uncompressed
    z.writestr(zipfile.ZipInfo('mimetype'), 'application/epub+zip',
               compress_type=zipfile.ZIP_STORED)
    z.writestr('META-INF/container.xml', CONTAINER)
    z.writestr('OEBPS/content.opf', OPF.format(
        title=TITLE, author=AUTHOR, manifest_items=manifest_items, spine_items=spine_items))
    z.writestr('OEBPS/nav.xhtml', NAV)
    z.writestr('OEBPS/toc.ncx', NCX.format(title=TITLE, nav_points=nav_points))
    z.writestr('OEBPS/style.css', STYLE)
    for i, ch in enumerate(chapters, 1):
        z.writestr(f'OEBPS/chapter{i}.xhtml', ch)
print('EPUB:', OUT_EPUB, os.path.getsize(OUT_EPUB), 'bytes')

# ---------------- Hebrew EPUB ----------------
# Deliberately declares NO page-progression-direction (like many real Hebrew
# EPUBs): the reader must work out the direction from the language.
OUT_HE = os.path.join(os.path.dirname(__file__), 'fixtures', 'test-hebrew.epub')
HE_PARA = '<p>זוהי פסקה {i} בפרק {n} של ספר הבדיקה. היא קיימת כדי לוודא שדפדוף בספר עברי מתקדם לכיוון הנכון, מימין לשמאל, גם בהקשה וגם בהחלקה.</p>'
with zipfile.ZipFile(OUT_HE, 'w') as z:
    z.writestr(zipfile.ZipInfo('mimetype'), 'application/epub+zip',
               compress_type=zipfile.ZIP_STORED)
    z.writestr('META-INF/container.xml', CONTAINER)
    z.writestr('OEBPS/content.opf', OPF.format(
        title='ספר בדיקה', author='מחבר', manifest_items=manifest_items,
        spine_items=spine_items).replace('<dc:language>en<', '<dc:language>he<'))
    z.writestr('OEBPS/nav.xhtml', NAV)
    z.writestr('OEBPS/toc.ncx', NCX.format(title='ספר בדיקה', nav_points=nav_points))
    z.writestr('OEBPS/style.css', STYLE)
    for n in range(1, 4):
        z.writestr(f'OEBPS/chapter{n}.xhtml', CHAPTER.format(n=n, paragraphs='\n'.join(
            HE_PARA.format(i=i, n=n) for i in range(1, 21))))
print('EPUB:', OUT_HE, os.path.getsize(OUT_HE), 'bytes')

# ---------------- minimal valid 2-page PDF ----------------
def make_pdf():
    objs = []
    objs.append(b'<< /Type /Catalog /Pages 2 0 R >>')                       # 1 catalog
    objs.append(b'<< /Type /Pages /Kids [3 0 R 4 0 R] /Count 2 >>')         # 2 pages
    for p in (1, 2):
        content = (f'BT /F1 24 Tf 72 700 Td (Everyread PDF test - page {p}) Tj ET\n'
                   f'BT /F1 14 Tf 72 660 Td (Rendered by pdf.js inside Everyread.) Tj ET').encode()
        objs.append(  # page objects 3 and 4
            f'<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] '
            f'/Resources << /Font << /F1 5 0 R >> >> '
            f'/Contents {6 if p == 1 else 7} 0 R >>'.encode())
    objs.append(b'<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>')  # 5 font
    for p in (1, 2):
        content = (f'BT /F1 24 Tf 72 700 Td (Everyread PDF test - page {p}) Tj ET\n'
                   f'BT /F1 14 Tf 72 660 Td (Rendered by pdf.js inside Everyread.) Tj ET').encode()
        objs.append(f'<< /Length {len(content)} >>\nstream\n'.encode() + content + b'\nendstream')

    out = bytearray(b'%PDF-1.4\n')
    offsets = []
    for i, body in enumerate(objs, 1):
        offsets.append(len(out))
        out += f'{i} 0 obj\n'.encode() + body + b'\nendobj\n'
    xref_pos = len(out)
    out += b'xref\n0 ' + str(len(objs) + 1).encode() + b'\n'
    out += b'0000000000 65535 f \n'
    for off in offsets:
        out += f'{off:010d} 00000 n \n'.encode()
    out += (b'trailer\n<< /Size ' + str(len(objs) + 1).encode()
            + b' /Root 1 0 R >>\nstartxref\n' + str(xref_pos).encode() + b'\n%%EOF\n')
    return bytes(out)

pdf = make_pdf()
with open(OUT_PDF, 'wb') as f:
    f.write(pdf)
print('PDF: ', OUT_PDF, len(pdf), 'bytes')
