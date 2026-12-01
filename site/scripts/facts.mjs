// Build-time facts for forgedock.io: version from npm, counts from GitHub.
// Any failure falls back to the last known values in facts.fallback.json; a build never breaks on the network.
import fs from 'node:fs'

const REPO = 'RapierCraftStudios/ForgeDock'
const BOTS = ['app/rapiercraft-forgedock', 'app/rapiercraft-forge']
const fallback = JSON.parse(fs.readFileSync(new URL('./facts.fallback.json', import.meta.url)))

const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December']
const fmt = (n) => Number(n).toLocaleString('en-US')
const iso = (d) => d.toISOString().slice(0, 10)

async function get(url, headers = {}) {
  const res = await fetch(url, { headers: { 'User-Agent': 'forgedock-site-build', ...headers }, signal: AbortSignal.timeout(15000) })
  if (!res.ok) throw new Error(`${res.status} ${url}`)
  return res
}
function gh(path) {
  const h = { Accept: 'application/vnd.github+json' }
  if (process.env.GITHUB_TOKEN) h.Authorization = `Bearer ${process.env.GITHUB_TOKEN}`
  return get(`https://api.github.com${path}`, h)
}
async function count(q) {
  const res = await gh(`/search/issues?per_page=1&q=${encodeURIComponent(`repo:${REPO} ${q}`)}`)
  return (await res.json()).total_count
}
async function releases() {
  let n = 0
  for (let page = 1; page <= 20; page++) {
    const list = await (await gh(`/repos/${REPO}/releases?per_page=100&page=${page}`)).json()
    n += list.length
    if (list.length < 100) break
  }
  return n
}

export async function getFacts(now = new Date()) {
  // the last complete calendar month
  const mStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1, 1))
  const mEnd = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 0))
  let raw
  try {
    const [version, mergedTotal, bots, monthCount, rel] = await Promise.all([
      get('https://registry.npmjs.org/forgedock/latest').then((r) => r.json()).then((j) => j.version),
      count('is:pr is:merged'),
      Promise.all(BOTS.map((a) => count(`is:pr is:merged author:${a}`))).then((xs) => xs.reduce((a, b) => a + b, 0)),
      count(`is:pr is:merged merged:${iso(mStart)}..${iso(mEnd)}`),
      releases(),
    ])
    raw = { version, mergedTotal, mergedBots: bots, monthCount, monthStart: iso(mStart), releases: rel, asOf: iso(now) }
    if (!/^\d+\.\d+\.\d+/.test(version) || !(mergedTotal > 0) || !(rel > 0)) throw new Error(`implausible facts ${JSON.stringify(raw)}`)
    console.log('[facts] live:', JSON.stringify(raw))
  } catch (e) {
    console.warn(`[facts] using fallback values (${e.message})`)
    raw = fallback
  }
  const m = new Date(raw.monthStart + 'T00:00:00Z')
  const a = new Date(raw.asOf + 'T00:00:00Z')
  return {
    raw,
    tokens: {
      VERSION: raw.version,
      MERGED_TOTAL: fmt(raw.mergedTotal),
      MERGED_TOTAL_RAW: String(raw.mergedTotal),
      MERGED_BOTS: fmt(raw.mergedBots),
      MERGED_BOTS_RAW: String(raw.mergedBots),
      MONTH_COUNT_RAW: String(raw.monthCount),
      MONTH_SHORT: `${MONTHS[m.getUTCMonth()].slice(0, 3)} ${m.getUTCFullYear()}`,
      MONTH_LONG: `${MONTHS[m.getUTCMonth()]} ${m.getUTCFullYear()}`,
      RELEASES_RAW: String(raw.releases),
      ASOF: `${a.getUTCDate()} ${MONTHS[a.getUTCMonth()]} ${a.getUTCFullYear()}`,
      ASOF_ISO: raw.asOf,
      // gauge needle positions (0..1)
      G_MONTH: Math.min(1, raw.monthCount / 1000).toFixed(2),
      G_RELEASES: Math.min(1, raw.releases / 300).toFixed(2),
    },
  }
}
