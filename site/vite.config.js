import { defineConfig } from 'vite'
import fs from 'node:fs'
import path from 'node:path'
import { getFacts } from './scripts/facts.mjs'

// Replaces __FD_<NAME>__ tokens with build-time facts in the page and in the text files agents read.
function facts() {
  let tokens = null
  let outDir = 'dist'
  const sub = (s, file) => {
    const out = s.replace(/__FD_([A-Z_]+)__/g, (m, k) => {
      if (!(k in tokens)) throw new Error(`[facts] unknown token ${m} in ${file}`)
      return tokens[k]
    })
    return out
  }
  return {
    name: 'fd-facts',
    configResolved(c) {
      outDir = path.resolve(c.root, c.build.outDir)
    },
    async buildStart() {
      tokens = (await getFacts()).tokens
    },
    transformIndexHtml(html) {
      return sub(html, 'index.html')
    },
    closeBundle() {
      if (!tokens || !fs.existsSync(outDir)) return
      for (const f of ['index.md', 'llms.txt', 'forgedock.json', 'sitemap.xml']) {
        const p = path.join(outDir, f)
        if (fs.existsSync(p)) fs.writeFileSync(p, sub(fs.readFileSync(p, 'utf8'), f))
      }
      // nothing may ship with a raw token
      for (const f of fs.readdirSync(outDir)) {
        const p = path.join(outDir, f)
        if (/\.(html|md|txt|json|xml)$/.test(f) && fs.readFileSync(p, 'utf8').includes('__FD_')) throw new Error(`[facts] unreplaced token in ${f}`)
      }
    },
  }
}

export default defineConfig({
  base: '/',
  plugins: [facts()],
  build: { target: 'es2022', assetsInlineLimit: 0, chunkSizeWarningLimit: 900 },
})
