// forgedock.io edge: static assets, plus content negotiation for agents.
// A request for "/" that prefers Markdown (Accept: text/markdown) gets /index.md.
export default {
  async fetch(request, env) {
    const url = new URL(request.url)
    if (url.pathname === '/' || url.pathname === '/index.html') {
      const accept = request.headers.get('accept') || ''
      const wantsMd = /text\/markdown/i.test(accept) && !/text\/html/i.test(accept)
      if (wantsMd) {
        const res = await env.ASSETS.fetch(new Request(new URL('/index.md', url), request))
        const out = new Response(res.body, res)
        out.headers.set('Content-Type', 'text/markdown; charset=utf-8')
        out.headers.set('Vary', 'Accept')
        return out
      }
    }
    return env.ASSETS.fetch(request)
  },
}
