// EVERYREAD ADDITION: nodes the app inserts into a book's pages (translations).
// They are not part of the book: positions (CFIs) must come out the same with
// and without them, or saved places, highlights and bookmarks would drift.

export const INSERTED_TAG = 'er-translation'

export const isInserted = node => node?.localName === INSERTED_TAG

/** Node filter for epubcfi.js: count children as if ours weren't there. */
export const bookNodes = node =>
    isInserted(node) ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT

const lastText = node => {
    if (node.nodeType === 3 || node.nodeType === 4) return node
    for (let child = node.lastChild; child; child = child.previousSibling) {
        const found = isInserted(child) ? null : lastText(child)
        if (found) return found
    }
    return null
}

// A boundary given as "nth child" of an element that holds insertions: say it
// as "end of the book text before it" instead.
const bookPoint = (container, offset) => {
    if (container.nodeType !== 1
    || !Array.from(container.childNodes).some(isInserted)) return [container, offset]
    for (let i = offset - 1; i >= 0; i--) {
        const child = container.childNodes[i]
        const text = isInserted(child) ? null : lastText(child)
        if (text) return [text, text.nodeValue.length]
    }
    return [container, 0]
}

/** The same range in terms of the book's own nodes. */
export const toBookRange = range => {
    const start = bookPoint(range.startContainer, range.startOffset)
    const end = bookPoint(range.endContainer, range.endOffset)
    if (start[0] === range.startContainer && start[1] === range.startOffset
    && end[0] === range.endContainer && end[1] === range.endOffset) return range
    const result = range.cloneRange()
    result.setStart(...start)
    result.setEnd(...end)
    return result
}
