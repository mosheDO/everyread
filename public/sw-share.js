// Share Target handler for Everyread — injected into the generated service
// worker (workbox `importScripts`). Share-target POSTs have no server to
// receive them (static hosting): the SW stores the shared files in Cache
// Storage and redirects into the app, which picks them up at boot and
// imports them through the normal (dedupe-aware) pipeline.

self.addEventListener('fetch', e => {
  if (e.request.method !== 'POST') return
  const url = new URL(e.request.url)
  if (!url.pathname.startsWith('/everyread/share-target')) return
  e.respondWith((async () => {
    try {
      const form = await e.request.formData()
      const files = [...form.getAll('books')].filter(f => f instanceof File)
      const cache = await caches.open('everyread-share')
      await cache.put('shared-meta', new Response(
        JSON.stringify(files.map(f => ({ name: f.name, type: f.type }))),
        { headers: { 'Content-Type': 'application/json' } }))
      for (let i = 0; i < files.length; i++)
        await cache.put('shared-' + i, new Response(files[i]))
      await cache.put('shared-count', new Response(String(files.length)))
      return Response.redirect('/everyread/?share=' + files.length, 303)
    } catch {
      return Response.redirect('/everyread/?share=error', 303)
    }
  })())
})
