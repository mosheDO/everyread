// Translation check: every language has exactly the English keys (same kind of
// value), and every key the app uses exists.  Usage: node tests/check_i18n.mjs
import { readFileSync, readdirSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { LANGUAGES } from '../src/i18n.js'

const root = fileURLToPath(new URL('..', import.meta.url))
const problems = []
const en = LANGUAGES.en.strings

for (const [code, { name, dir, strings }] of Object.entries(LANGUAGES)) {
  if (!name || !['ltr', 'rtl'].includes(dir)) problems.push(`${code}: bad name/dir`)
  for (const k of Object.keys(en)) {
    if (!(k in strings)) problems.push(`${code}: missing "${k}"`)
    else if (typeof strings[k] !== typeof en[k]) problems.push(`${code}: "${k}" is a ${typeof strings[k]}`)
  }
  for (const k of Object.keys(strings)) if (!(k in en)) problems.push(`${code}: extra "${k}"`)
}

const used = new Set()
const collect = (file, re) => {
  for (const m of readFileSync(root + file, 'utf8').matchAll(re)) {
    used.add(m[1])
    if (!(m[1] in en)) problems.push(`${file}: unknown key "${m[1]}"`)
  }
}
collect('index.html', /data-i18n(?:-\w+)?="([^"]+)"/g)
for (const dir of ['src/', 'src/engines/'])
  for (const f of readdirSync(root + dir))
    if (f.endsWith('.js')) collect(dir + f, /\btf?\('(\w+)'(?=[,)])/g)
for (const k of Object.keys(en))
  if (!used.has(k) && !k.startsWith('lang_')) problems.push(`unused key "${k}"`)

if (problems.length) {
  console.error(problems.join('\n'))
  process.exit(1)
}
console.log(`i18n: ${Object.keys(en).length} keys × ${Object.keys(LANGUAGES).length} languages OK`)
