import './style.css'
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
document.querySelectorAll('.s, .foot').forEach((sec) => sec.querySelectorAll('.rv-fade').forEach((el, k) => el.style.setProperty('--d', k)))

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
  veil.classList.toggle('off', stage > 5.5)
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
document.querySelectorAll('.s, .foot').forEach((s) => io.observe(s))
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

// ---------- live lane board ----------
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
const STEPS = ['validate', 'plan', 'build', 'review', 'ci', 'merge']
const rowsEl = document.getElementById('rows')
const mergedEl = document.getElementById('mergedN')
let nextIssue = 0
let merged = 0
const lanes = [4, 2, 3, 1, 0].map((stage) => ({ issue: POOL[nextIssue++ % POOL.length], stage, fix: false }))
function label(l) {
  if (l.stage >= 6) return ['st-ok', 'merged']
  if (l.fix) return ['st-info', 'fix round']
  return ['st-run', STEPS[l.stage]]
}
function drawBoard() {
  rowsEl.innerHTML = lanes
    .map((l) => {
      const cells = STEPS.map((_, k) => {
        let cls = 'cell'
        if (k < l.stage || l.stage >= 6) cls += ' done'
        else if (k === l.stage) cls += l.fix ? ' fix' : ' run'
        return `<i class="${cls}"></i>`
      }).join('')
      const [c, t] = label(l)
      return `<div class="row${l.stage < 6 && l.stage === 3 ? ' hot' : ''}"><b>#${l.issue[0]}</b><span class="t">${l.issue[1]}</span>${cells}<span class="st ${c}">${t}</span></div>`
    })
    .join('')
  mergedEl.textContent = merged
}
function laneTick() {
  const l = lanes[Math.floor(Math.random() * lanes.length)]
  if (l.stage >= 6) {
    l.issue = POOL[nextIssue++ % POOL.length]
    l.stage = 0
    l.fix = false
  } else if (l.stage === 3 && !l.fix && Math.random() < 0.4) l.fix = true
  else {
    l.fix = false
    l.stage++
    if (l.stage >= 6) merged++
  }
  drawBoard()
}
drawBoard()
if (!reduced) setInterval(laneTick, 900)

// ---------- copy buttons ----------
document.querySelectorAll('[data-copy]').forEach((b) =>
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

// ---------- cursor ----------
const cursor = document.getElementById('cursor')
if (!reduced && window.matchMedia('(hover: hover)').matches) {
  let x = -100
  let y = -100
  let cx = -100
  let cy = -100
  window.addEventListener(
    'pointermove',
    (e) => {
      x = e.clientX
      y = e.clientY
      cursor.classList.add('on')
    },
    { passive: true },
  )
  document.addEventListener('pointerover', (e) => cursor.classList.toggle('big', !!e.target.closest('a, button')))
  const loop = () => {
    cx += (x - cx) * 0.2
    cy += (y - cy) * 0.2
    cursor.style.transform = `translate3d(${cx}px, ${cy}px, 0)`
    requestAnimationFrame(loop)
  }
  loop()
}
