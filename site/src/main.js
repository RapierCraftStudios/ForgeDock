import './style.css'
import './assets.css'
import Lenis from 'lenis'
import { createScene } from './gl.js'

const reduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches
const root = document.documentElement
root.classList.add('js', 'is-loading')

// ---------- word-split headlines ----------
function split(el) {
  let i = 0
  const walk = (node) => {
    for (const child of [...node.childNodes]) {
      if (child.nodeType === 3) {
        const frag = document.createDocumentFragment()
        for (const part of child.textContent.split(/(\s+)/)) {
          if (!part) continue
          if (/^\s+$/.test(part)) frag.append(' ')
          else {
            const w = document.createElement('span')
            w.className = 'w'
            const inner = document.createElement('span')
            inner.textContent = part
            inner.style.setProperty('--i', i++)
            w.append(inner)
            frag.append(w)
          }
        }
        child.replaceWith(frag)
      } else if (child.nodeType === 1 && child.tagName !== 'BR') walk(child)
    }
  }
  walk(el)
}
document.querySelectorAll('.rv').forEach(split)
document.querySelectorAll('.s, .faq, .foot').forEach((sec) => sec.querySelectorAll('.rv-fade').forEach((el, k) => el.style.setProperty('--d', k)))

// ---------- loader ----------
const ldnum = document.getElementById('ldnum')
const ldbar = document.getElementById('ldbar')
let shown = 0
function setProgress(p) {
  const v = Math.round(p * 100)
  if (v <= shown) return
  shown = v
  ldnum.textContent = String(v).padStart(3, '0')
  ldbar.style.transform = `scaleX(${p})`
}

// ---------- vortex labels: real issues riding the intake spiral ----------
const TAGS = [
  [6351, 'Route needs-human by cause'],
  [6350, 'Detect sibling issues'],
  [6348, 'Route host-only lanes'],
  [6345, 'Design decisions bind the contract'],
  [6342, 'Normalise failure signatures'],
  [6340, '0 tests is contract.invalid'],
  [6330, 'Legacy ids keep 200k window'],
  [6363, 'Park futile fix rounds'],
  [6361, 'Plan + contract in one session'],
]
const tagLayer = document.getElementById('tags')
const tagEls = TAGS.map(([n, t]) => {
  const el = document.createElement('div')
  el.className = 'tag'
  el.innerHTML = `<i></i><b>#${n}</b><span>${t}</span>`
  tagLayer.append(el)
  return el
})
const maxTags = window.innerWidth < 760 ? 4 : TAGS.length
function onFrame({ labels }) {
  if (!labels) {
    if (tagLayer.dataset.on) {
      tagEls.forEach((el) => (el.style.opacity = 0))
      delete tagLayer.dataset.on
    }
    return
  }
  tagLayer.dataset.on = '1'
  labels.forEach((l, i) => {
    const el = tagEls[i]
    if (i >= maxTags) return (el.style.opacity = 0)
    // on phones the copy sits in the lower half: keep labels out of it
    const W = window.innerWidth
    const keep = W < 760 ? Math.min(1, Math.max(0, (window.innerHeight * 0.4 - l.y) / 60)) : Math.min(1, Math.max(0, (W - 300 - l.x) / 80))
    el.style.opacity = (l.a * keep).toFixed(3)
    el.style.transform = `translate3d(${l.x.toFixed(1)}px, ${l.y.toFixed(1)}px, 0)`
  })
}

// ---------- scene ----------
const canvas = document.getElementById('gl')
let scene = null
const t0 = performance.now()
const fontsReady = document.fonts ? document.fonts.ready.catch(() => {}) : Promise.resolve()
try {
  scene = await createScene(canvas, { reduced, onProgress: (p) => setProgress(p * 0.9), onFrame })
} catch (e) {
  console.warn('WebGL unavailable', e)
  root.classList.add('no-gl')
}
await fontsReady
setProgress(1)
await new Promise((r) => setTimeout(r, Math.max(0, 1300 - (performance.now() - t0))))

const loader = document.getElementById('loader')
loader.classList.add('out')
root.classList.remove('is-loading')
setTimeout(() => loader.remove(), 1200)
if (scene) reduced ? scene.renderOnce() : scene.start()

// ---------- smooth scroll ----------
let lenis = null
if (!reduced) {
  lenis = new Lenis({ lerp: 0.085, wheelMultiplier: 0.9, touchMultiplier: 1.4 })
  const raf = (t) => {
    lenis.raf(t)
    requestAnimationFrame(raf)
  }
  requestAnimationFrame(raf)
}
document.querySelectorAll('a[href^="#"]').forEach((a) =>
  a.addEventListener('click', (e) => {
    const target = document.querySelector(a.getAttribute('href'))
    if (!target) return
    e.preventDefault()
    if (lenis) lenis.scrollTo(target, { duration: 1.8 })
    else target.scrollIntoView()
  }),
)

// ---------- scroll → stage ----------
const sections = [...document.querySelectorAll('.s[data-stage]')]
const railLinks = [...document.querySelectorAll('.rail a')]
const railbar = document.getElementById('railbar')
const nav = document.querySelector('.nav')
const veil = document.getElementById('veil')
const veilR = document.getElementById('veilR')
let geo = []
function measure() {
  geo = sections.map((s) => ({ top: s.offsetTop, h: s.offsetHeight }))
}
const smooth = (a, b, x) => {
  const t = Math.min(1, Math.max(0, (x - a) / (b - a)))
  return t * t * (3 - 2 * t)
}
let lastRail = -1
function onScroll() {
  const y = window.scrollY
  const c = y + window.innerHeight * 0.5
  let stage = 0
  for (let i = 0; i < geo.length; i++) {
    const g = geo[i]
    if (c >= g.top) {
      const local = (c - g.top) / g.h
      stage = i + (i < geo.length - 1 ? smooth(0.6, 1.0, local) : 0)
    }
  }
  stage = Math.min(6, stage)
  scene?.setStage(stage)
  const active = Math.round(stage)
  if (active !== lastRail) {
    railLinks.forEach((a, k) => a.classList.toggle('on', k === active))
    lastRail = active
  }
  const max = document.documentElement.scrollHeight - window.innerHeight
  railbar.style.transform = `scaleY(${max > 0 ? y / max : 0})`
  nav.classList.toggle('solid', y > 40)
  const onRight = Math.abs(stage - 3) < 0.5 || stage > 5.5
  veil.classList.toggle('off', onRight || (stage > 4.5 && stage <= 5.5))
  veilR.classList.toggle('off', !onRight)
}
measure()
onScroll()
window.addEventListener('resize', () => {
  measure()
  onScroll()
})
if (lenis) lenis.on('scroll', onScroll)
else window.addEventListener('scroll', onScroll, { passive: true })
window.addEventListener('load', () => {
  measure()
  onScroll()
})

// ---------- reveals ----------
const io = new IntersectionObserver(
  (entries) =>
    entries.forEach((e) => {
      if (!e.isIntersecting) return
      e.target.classList.add('in')
      io.unobserve(e.target)
      if (e.target.id === 'merge') countUp(e.target)
    }),
  { threshold: 0.18 },
)
document.querySelectorAll('.s, .faq, .foot').forEach((s) => io.observe(s))
document.getElementById('forge').classList.add('in')

function countUp(sec) {
  sec.querySelectorAll('[data-count]').forEach((el) => {
    const to = Number(el.dataset.count)
    if (reduced) {
      el.textContent = to.toLocaleString('en-US')
      return
    }
    const start = performance.now()
    const tick = (now) => {
      const p = Math.min(1, (now - start) / 1800)
      const e = 1 - Math.pow(1 - p, 4)
      el.textContent = Math.round(to * e).toLocaleString('en-US')
      if (p < 1) requestAnimationFrame(tick)
    }
    requestAnimationFrame(tick)
  })
}

// ---------- lane schematic: ingots travel station to station, then drop onto main ----------
const POOL = [
  [6361, 'Plan and contract in one session'],
  [6363, 'Park futile fix rounds'],
  [6351, 'Route needs-human by cause'],
  [6350, 'Detect sibling issues before contract freeze'],
  [6348, 'Route host-only lanes at placement'],
  [6345, 'Newer design decisions bind the contract'],
  [6342, 'Normalise failure signatures by class'],
  [6359, 'Overlap the precheck lead'],
  [6330, 'Legacy model ids keep the 200k window'],
  [6340, '0 tests collected is contract.invalid'],
]
const schem = document.getElementById('schem')
const mainLine = schem.querySelector('.schem-main')
const mergedEl = document.getElementById('mergedN')
let nextIssue = 0
let merged = 0
const lanes = [3, 1, 2, 0, 4].map((stage) => {
  const el = document.createElement('div')
  el.className = 'lane-row'
  el.innerHTML = `<span class="lr-label"></span><span class="lr-title"></span><i class="lr-line"></i>${[0, 1, 2, 3, 4]
    .map((k) => `<i class="stn" style="left:calc(var(--lx) + (100% - var(--lx) - var(--bus) - 12px) * ${k / 4})"></i>`)
    .join('')}<i class="ingot"></i>`
  schem.insertBefore(el, mainLine)
  const lane = { el, ingot: el.querySelector('.ingot'), stns: [...el.querySelectorAll('.stn')], stage, fix: false, busy: false }
  setIssue(lane, POOL[nextIssue++ % POOL.length])
  paint(lane)
  return lane
})
function setIssue(lane, issue) {
  lane.issue = issue
  lane.el.querySelector('.lr-label').textContent = `#${issue[0]}`
  lane.el.querySelector('.lr-title').textContent = issue[1]
}
function paint(lane) {
  const x = Math.min(lane.stage, 4) / 4
  lane.el.style.setProperty('--x', x)
  lane.ingot.classList.toggle('fix', lane.fix)
  lane.stns.forEach((s, k) => s.classList.toggle('past', k < lane.stage))
}
function laneTick() {
  const free = lanes.filter((l) => !l.busy)
  if (!free.length) return
  const l = free[Math.floor(Math.random() * free.length)]
  if (l.stage === 3 && !l.fix && Math.random() < 0.4) {
    l.fix = true // review found something: a fix round
    return paint(l)
  }
  l.fix = false
  if (l.stage < 4) {
    l.stage++
    return paint(l)
  }
  // through ci: drop onto main
  l.busy = true
  l.stns.forEach((s) => s.classList.add('past'))
  l.ingot.classList.add('merged')
  setTimeout(() => {
    mainLine.classList.add('flash')
    merged++
    mergedEl.textContent = merged
    l.ingot.classList.add('gone')
  }, 850)
  setTimeout(() => mainLine.classList.remove('flash'), 1250)
  setTimeout(() => {
    // next issue enters at validate, with no transition back across the rail
    l.el.classList.add('reset')
    l.ingot.classList.add('reset')
    l.ingot.classList.remove('merged', 'gone')
    l.stage = 0
    setIssue(l, POOL[nextIssue++ % POOL.length])
    paint(l)
    void l.el.offsetWidth
    l.el.classList.remove('reset')
    l.ingot.classList.remove('reset')
    l.busy = false
  }, 1500)
}
if (!reduced) setInterval(laneTick, 850)

// ---------- barcode from the issue number (Code-39-ish bar widths, deterministic) ----------
document.querySelectorAll('.barcode').forEach((el) => {
  const seed = String(el.dataset.code)
  let h = 2166136261
  for (const ch of seed + '*forgedock*') h = Math.imul(h ^ ch.charCodeAt(0), 16777619)
  let bars = ''
  for (let i = 0; i < 38; i++) {
    h = Math.imul(h ^ (h >>> 13), 1274126177)
    const w = 1 + ((h >>> 3) & 3)
    const gap = 1 + ((h >>> 7) & 1)
    bars += `<b style="width:${w}px;margin-right:${gap}px"></b>`
  }
  el.innerHTML = bars
})

// ---------- console types itself out when it comes into view ----------
const typed = document.getElementById('typed')
if (typed) {
  const lines = JSON.parse(typed.dataset.lines)
  const esc = (t) => t.replace(/&/g, '&amp;').replace(/</g, '&lt;')
  const render = (upto, partial) =>
    lines
      .slice(0, upto)
      .map(([k, t]) => (k === 'p' ? `<span class="p">$</span> ${esc(t)}` : `<span class="${k}">${esc(t)}</span>`))
      .concat(partial === undefined ? [] : [partial])
      .join('\n')
  if (reduced) typed.innerHTML = render(lines.length)
  else {
    typed.innerHTML = '<span class="caret"></span>'
    const go = () => {
      let i = 0
      const next = () => {
        if (i >= lines.length) return (typed.innerHTML = render(lines.length) + '<span class="caret"></span>')
        const [k, t] = lines[i]
        if (k !== 'p') {
          i++
          typed.innerHTML = render(i) + '\n<span class="caret"></span>'
          return setTimeout(next, k === 'o' ? 500 : 260)
        }
        let c = 0
        const type = () => {
          c++
          typed.innerHTML = render(i, `<span class="p">$</span> ${esc(t.slice(0, c))}<span class="caret"></span>`)
          if (c < t.length) setTimeout(type, 28 + Math.random() * 40)
          else {
            i++
            setTimeout(next, 420)
          }
        }
        type()
      }
      next()
    }
    new IntersectionObserver((es, o) => {
      if (es.some((e) => e.isIntersecting)) {
        o.disconnect()
        setTimeout(go, 600)
      }
    }, { threshold: 0.5 }).observe(typed)
  }
}

// ---------- workbench station keys ----------
document.querySelectorAll('.st-copy').forEach((b) =>
  b.addEventListener('click', async () => {
    const row = b.closest('.st-row')
    try {
      await navigator.clipboard.writeText(b.dataset.copy)
      b.textContent = 'copied'
    } catch {
      const r = document.createRange()
      r.selectNodeContents(row.querySelector('.st-cmd'))
      const sel = window.getSelection()
      sel.removeAllRanges()
      sel.addRange(r)
      b.textContent = 'selected'
    }
    row.classList.add('lit')
    setTimeout(() => {
      b.textContent = 'copy'
      row.classList.remove('lit')
    }, 1600)
  }),
)

// ---------- ignition switch: flip, light, copy, and fire the forge ----------
document.querySelectorAll('[data-ignite]').forEach((b) => {
  const state = b.querySelector('.ign-state')
  const idle = state.textContent
  let timer = 0
  b.addEventListener('click', async () => {
    b.classList.add('on')
    scene?.ignite()
    let ok = true
    try {
      await navigator.clipboard.writeText(b.dataset.copy)
    } catch {
      ok = false
      const r = document.createRange()
      r.selectNodeContents(b.querySelector('.ign-cmd'))
      const sel = window.getSelection()
      sel.removeAllRanges()
      sel.addRange(r)
    }
    state.textContent = ok ? 'Ignited · copied to clipboard' : 'Ignited · command selected'
    clearTimeout(timer)
    timer = setTimeout(() => {
      b.classList.remove('on')
      state.textContent = idle
    }, 2600)
  })
})

// ---------- copy buttons ----------
document.querySelectorAll('[data-copy]:not([data-ignite]):not(.st-copy)').forEach((b) =>
  b.addEventListener('click', async () => {
    const hint = b.querySelector('.hint')
    try {
      await navigator.clipboard.writeText(b.dataset.copy)
      if (hint) {
        hint.textContent = 'copied'
        setTimeout(() => (hint.textContent = 'copy'), 1600)
      } else {
        const old = b.textContent
        b.textContent = 'Copied: npx forgedock demo'
        setTimeout(() => (b.textContent = old), 1600)
      }
    } catch {
      const r = document.createRange()
      r.selectNodeContents(b)
      const s = window.getSelection()
      s.removeAllRanges()
      s.addRange(r)
    }
  }),
)
