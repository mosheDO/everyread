// Puts several files into one ZIP. They are stored as they are: most book
// formats are compressed already. Files are read a piece at a time and the ZIP
// only refers to them, so large books don't fill the memory.

const TABLE = Uint32Array.from({ length: 256 }, (_, n) => {
  for (let k = 0; k < 8; k++) n = n & 1 ? 0xedb88320 ^ (n >>> 1) : n >>> 1
  return n
})

async function crc32(blob) {
  let crc = -1
  const reader = blob.stream().getReader()
  for (;;) {
    const { done, value } = await reader.read()
    if (done) return (crc ^ -1) >>> 0
    for (let i = 0; i < value.length; i++) crc = TABLE[(crc ^ value[i]) & 255] ^ (crc >>> 8)
  }
}

/** Little-endian bytes of [size, value] pairs. */
function bytes(...fields) {
  const view = new DataView(new ArrayBuffer(fields.reduce((sum, [size]) => sum + size, 0)))
  let at = 0
  for (const [size, value] of fields) {
    if (size === 2) view.setUint16(at, value, true)
    else view.setUint32(at, value, true)
    at += size
  }
  return view.buffer
}

// "Book.epub", "Book (2).epub", …: capitals make no difference on some systems
function uniqueName(name, taken) {
  const dot = name.lastIndexOf('.')
  let unique = name
  for (let n = 2; taken.has(unique.toLowerCase()); n++) unique = `${name.slice(0, dot)} (${n})${name.slice(dot)}`
  taken.add(unique.toLowerCase())
  return unique
}

/** A ZIP Blob of these Files. Throws a RangeError over 4 GB or 65,534 files,
 *  the most that this simple form of ZIP can hold. */
export async function zipFiles(files) {
  const total = files.reduce((sum, f) => sum + f.size + 1024, 0) // more than enough for the headers
  if (total > 0xffffffff || files.length > 65534) throw new RangeError('too much for one ZIP')
  const now = new Date()
  const time = now.getHours() << 11 | now.getMinutes() << 5 | now.getSeconds() >> 1
  const date = (now.getFullYear() - 1980) << 9 | (now.getMonth() + 1) << 5 | now.getDate()
  const parts = [], directory = [], taken = new Set()
  let offset = 0
  for (const file of files) {
    const name = new TextEncoder().encode(uniqueName(file.name, taken))
    const common = [
      [2, 20], [2, 0x800], // version 2.0; names are UTF-8
      [2, 0], [2, time], [2, date], // stored
      [4, await crc32(file)], [4, file.size], [4, file.size], [2, name.length], [2, 0],
    ]
    const header = bytes([4, 0x04034b50], ...common)
    parts.push(header, name, file)
    directory.push(bytes([4, 0x02014b50], [2, 20], ...common, [2, 0], [2, 0], [2, 0], [4, 0], [4, offset]), name)
    offset += header.byteLength + name.length + file.size
  }
  const size = directory.reduce((sum, d) => sum + d.byteLength, 0)
  const end = bytes([4, 0x06054b50], [2, 0], [2, 0], [2, files.length], [2, files.length],
    [4, size], [4, offset], [2, 0])
  return new Blob([...parts, ...directory, end], { type: 'application/zip' })
}
