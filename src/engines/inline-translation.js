// Reading help: translations inside the book's own pages.
//   'tap': the tapped sentence gets its translation right under it
//   'all': every paragraph gets one, from the current page onward
// Each is an <er-translation> whose text sits in a shadow root, so search, read
// aloud and text selection never see it; vendor/foliate-js/inserted.js keeps
// saved positions blind to the element itself.

import { INSERTED_TAG, isInserted } from '../vendor/foliate-js/inserted.js'

const STYLE = `
  :host { display: block !important; margin: .15em 0 .4em !important; padding: 0 !important;
    font-size: .86em !important; font-style: normal !important; font-weight: 400 !important;
    font-variant: normal !important; line-height: 1.45 !important; letter-spacing: normal !important;
    text-transform: none !important; text-indent: 0 !important; text-align: start !important;
    text-decoration: none !important; white-space: normal !important; vertical-align: baseline !important;
    float: none !important; hyphens: manual !important; break-inside: avoid !important;
    user-select: none !important; -webkit-user-select: none !important }
  :host([hidden]) { display: none !important }
  div { padding-inline-start: .7em; border-inline-start: 2px solid #c98a3c; opacity: .78 }`
const RTL_LANGS = ['he', 'ar']

const SKIP = 'script, style, rt, rp, pre, code, math, svg, [hidden]'
// footnote marks: their digits would end up inside the translated sentence
const isNoteMark = el => el.localName === 'sup' && /^[\s\d*†‡[\]()]*$/.test(el.textContent)

const isInline = el => /^(inline|contents|ruby)/.test(el.ownerDocument.defaultView.getComputedStyle(el).display)
const blockOf = node => {
  let el = node.nodeType === 1 ? node : node.parentElement
  while (el?.parentElement && el !== el.ownerDocument.body && isInline(el)) el = el.parentElement
  return el
}

/** Every block that holds text itself, in reading order:
 *  Map<element, { text, pieces: [{ node, start }] }>.
 *  `text` has one character per book character, plus a space for each <br>. */
function readBlocks(root) {
  const blocks = new Map()
  const blockOfParent = new Map() // styles are slow to ask for
  const walker = root.ownerDocument.createTreeWalker(root, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT, {
    acceptNode: n => n.nodeType === 1 && (isInserted(n) || n.matches(SKIP) || isNoteMark(n))
      ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT,
  })
  let afterBreak = false
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    if (node.nodeType === 1) { if (node.localName === 'br') afterBreak = true; continue }
    const parent = node.parentElement
    if (!blockOfParent.has(parent)) blockOfParent.set(parent, blockOf(node))
    const el = blockOfParent.get(parent)
    if (!blocks.has(el)) blocks.set(el, { text: '', pieces: [] })
    const block = blocks.get(el)
    if (afterBreak && block.text) block.text += ' '
    afterBreak = false
    block.pieces.push({ node, start: block.text.length })
    // a line break in the file is not the end of a sentence
    block.text += node.nodeValue.replace(/\s/g, ' ')
  }
  for (const [el, { text }] of blocks) if (!/\p{L}/u.test(text)) blocks.delete(el)
  return blocks
}

const ABBREVIATION = /(?:^|[\s("'“‘])(?:Mr|Mrs|Ms|Messrs|Dr|Prof|St|Sr|Jr|Mt|Capt|Col|Gen|Lt|Sgt|Rev|Hon|vs|[A-HJ-Z])\.\s*$/

/** The sentence around a position in a block's text: { start, end }, trimmed. */
export function sentenceAt(text, offset, lang) {
  const sentences = []
  for (const { index, segment } of new Intl.Segmenter(lang, { granularity: 'sentence' }).segment(text)) {
    const last = sentences.at(-1)
    if (last && ABBREVIATION.test(text.slice(last.start, last.end))) last.end = index + segment.length
    else sentences.push({ start: index, end: index + segment.length })
  }
  const { start, end } = sentences.find(s => offset < s.end) ?? sentences.at(-1)
  const raw = text.slice(start, end)
  return { start: start + raw.length - raw.trimStart().length, end: start + raw.trimEnd().length }
}

const clean = s => s.replace(/\s+/g, ' ').trim()

/**
 *   view:      the reading <foliate-view>
 *   translate: async (text, { online }) → translated string
 *   onError:   a translation failed
 *   onOffPage: (text, translation) — the sentence ends at the bottom of the
 *              page, so its translation would land on the next one: show it
 *              some other way
 */
export function createReadingHelp({ view, translate, onError, onOffPage }) {
  let mode = 'off', src = 'en', tgt = 'en'
  let epoch = 0 // changes with the mode, language or chapter: drops late results
  const shown = new Map() // inserted element → { el: its block, start: sentence start }

  const currentDoc = () => view.renderer?.getContents?.()[0]?.doc
  const pause = ms => new Promise(r => setTimeout(r, ms))

  const make = (doc, text) => {
    const host = doc.createElement(INSERTED_TAG)
    const style = doc.createElement('style')
    style.textContent = STYLE
    const body = doc.createElement('div')
    body.lang = tgt
    body.dir = RTL_LANGS.includes(tgt) ? 'rtl' : 'ltr'
    body.textContent = text
    host.attachShadow({ mode: 'open' }).append(style, body)
    return host
  }
  const setText = (host, text) => { host.shadowRoot.querySelector('div').textContent = text }
  const remove = host => {
    const parent = host.parentNode
    shown.delete(host)
    host.remove()
    parent?.normalize() // rejoin the text it was put into
  }
  const removeAll = () => { for (const host of [...shown.keys()]) remove(host) }

  /** Change the page, then lay it out again in the same place. Never while it
   *  is turning: the paginator would return to the page being left. */
  const change = async (stillWanted, fn) => {
    while (view.renderer?.locked) await pause(40)
    if (!view.isConnected || !stillWanted()) return false
    fn()
    view.renderer.render()
    return true
  }

  // ---------- one sentence ----------

  const caretAt = (doc, x, y) => {
    const p = doc.caretPositionFromPoint?.(x, y)
    if (p) return { node: p.offsetNode, offset: p.offset }
    const r = doc.caretRangeFromPoint?.(x, y)
    return r && { node: r.startContainer, offset: r.startOffset }
  }
  const pointIn = ({ pieces }, offset) => {
    const { node, start } = pieces.findLast(p => p.start < offset) ?? pieces[0]
    return [node, Math.min(offset - start, node.nodeValue.length)]
  }
  /** The sentence under a point, or null when there is no text there. */
  const sentenceUnder = (doc, x, y) => {
    const caret = caretAt(doc, x, y)
    if (caret?.node.nodeType !== 3) return null
    const el = blockOf(caret.node)
    const block = readBlocks(el).get(el)
    const piece = block?.pieces.find(p => p.node === caret.node)
    if (!piece) return null
    const { start, end } = sentenceAt(block.text, piece.start + caret.offset, src)
    const range = doc.createRange()
    range.setStart(...pointIn(block, start + 1))
    range.setEnd(...pointIn(block, end))
    // the caret snaps to the nearest text: a tap on blank paper is not on it
    const near = 8
    const hit = [...range.getClientRects()].some(r => x >= r.left - near && x <= r.right + near
      && y >= r.top - near && y <= r.bottom + near)
    const text = clean(block.text.slice(start, end))
    return hit && /\p{L}/u.test(text) ? { el, block, start, end, text } : null
  }
  const insertAfter = ({ el, block, end }, host) => {
    const [node, offset] = pointIn(block, end)
    if (offset < node.nodeValue.length) return node.splitText(offset).before(host)
    // out of <em>, <a>… that end together with the sentence
    let at = node
    while (at.parentNode !== el && !at.nextSibling) at = at.parentNode
    at.after(host)
  }
  const onPage = host => {
    const frame = host.ownerDocument.defaultView.frameElement.getBoundingClientRect()
    const page = view.getBoundingClientRect()
    const r = host.getBoundingClientRect()
    const middle = frame.left + (r.left + r.right) / 2
    return middle > page.left && middle < page.right
  }

  const translateSentence = async sentence => {
    const doc = sentence.el.ownerDocument
    const started = epoch
    const host = make(doc, '…')
    shown.set(host, { el: sentence.el, start: sentence.start })
    const wanted = () => started === epoch && shown.has(host)
    const place = () => `${view.renderer.page}`
    const page = place()
    if (!await change(wanted, () => insertAfter(sentence, host))) return shown.delete(host)
    try {
      const out = await translate(sentence.text, { online: true })
      if (!await change(wanted, () => setText(host, out))) return
      await pause(60)
      if (!wanted() || place() !== page || onPage(host)) return
      if (await change(wanted, () => remove(host))) onOffPage(sentence.text, out)
    } catch (e) {
      if (await change(wanted, () => remove(host))) onError(e)
    }
  }

  /** A tap in the middle of the page. True when it was on a sentence. */
  const tap = (doc, e) => {
    if (mode !== 'tap') return false
    if (shown.has(e.target)) {
      change(() => shown.has(e.target), () => remove(e.target))
      return true
    }
    const sentence = sentenceUnder(doc, e.clientX, e.clientY)
    if (!sentence) return false
    const open = [...shown].find(([, s]) => s.el === sentence.el && s.start === sentence.start)?.[0]
    if (open) change(() => shown.has(open), () => remove(open))
    else translateSentence(sentence)
    return true
  }

  // ---------- every paragraph ----------

  const AHEAD_CHARS = 3000 // a few pages: ready before the reader gets there
  let filling = false, again = false
  let blocksDoc = null, blocks = []
  const isSelecting = doc => { const s = doc.getSelection(); return !!s && !s.isCollapsed }

  /** Untranslated blocks: [those on this page, those soon to come]. */
  const missing = doc => {
    if (blocksDoc !== doc) {
      blocksDoc = doc
      blocks = [...readBlocks(doc.body)].map(([el, { text }]) => ({ el, text: clean(text) }))
        .filter(({ el }) => el.getClientRects().length) // hidden notes
    }
    const range = view.lastLocation?.range
    if (range?.startContainer.ownerDocument !== doc) return [[], []]
    const done = new Set([...shown.values()].map(s => s.el))
    const here = [], ahead = []
    let chars = 0
    for (const b of blocks) {
      const whole = doc.createRange()
      whole.selectNodeContents(b.el)
      if (whole.compareBoundaryPoints(Range.START_TO_END, range) <= 0) continue // ends before the page
      const visible = whole.compareBoundaryPoints(Range.END_TO_START, range) < 0
      if (!visible && (chars += b.text.length) > AHEAD_CHARS && ahead.length) break
      if (!done.has(b.el)) (visible ? here : ahead).push(b)
    }
    return [here, ahead]
  }

  const fill = async () => {
    if (mode !== 'all') return
    if (filling) { again = true; return }
    filling = true
    const started = epoch
    try {
      do {
        again = false
        const doc = currentDoc()
        if (!doc?.body) break
        const [here, ahead] = missing(doc)
        // this page at once, so its text moves only one time
        for (const batch of [here, ...ahead.map(b => [b])]) {
          if (!batch.length) continue
          const outs = await Promise.all(batch.map(b => translate(b.text, { online: false })))
          while (isSelecting(doc) && started === epoch && view.isConnected) await pause(300)
          const added = await change(() => started === epoch && currentDoc() === doc, () => {
            batch.forEach(({ el }, i) => {
              const host = make(doc, outs[i])
              shown.set(host, { el, start: 0 })
              // a list item's own text comes before the list inside it
              const lastOwn = readBlocks(el).get(el)?.pieces.at(-1)?.node
              let at = lastOwn
              while (at && at.parentNode !== el) at = at.parentNode
              const inner = [...el.children].find(c => !isInserted(c) && !isInline(c)
                && at && at.compareDocumentPosition(c) & Node.DOCUMENT_POSITION_FOLLOWING)
              if (inner) inner.before(host)
              else el.append(host)
            })
          })
          if (!added || again) break
        }
      } while (again && started === epoch)
    } catch (e) {
      if (started === epoch) onError(e)
    } finally {
      filling = false
      // the mode or chapter changed while this was busy
      if (started !== epoch) fill()
    }
  }

  return {
    get mode() { return mode },
    /** Translations are on the page now, so it has more pages than the book. */
    get active() { return shown.size > 0 },
    async set(next) {
      if (next.mode === mode && next.src === src && next.tgt === tgt) return
      ;({ mode, src, tgt } = next)
      epoch++
      if (shown.size) await change(() => true, removeAll)
      fill()
    },
    tap,
    /** The selected text as the book has it: a translation in between would
     *  otherwise swallow the space between two sentences. */
    selectedText(sel) {
      const inside = [...shown.keys()].filter(host => sel.containsNode(host))
      for (const host of inside) host.hidden = true
      const text = sel.toString()
      for (const host of inside) host.hidden = false
      return text
    },
    /** A chapter was loaded: what was inserted went away with the last one. */
    onLoad() { epoch++; shown.clear() },
    onRelocate: fill,
    destroy() { mode = 'off'; epoch++; shown.clear() },
  }
}
