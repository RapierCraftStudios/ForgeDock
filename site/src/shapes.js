// Particle formations. Each returns a Float32Array of N xyz positions (world units; the view is ~4.4 tall).
import * as THREE from 'three'

const rnd = (a = 1, b) => (b === undefined ? Math.random() * a : a + Math.random() * (b - a))
const gauss = () => {
  let u = 0
  let v = 0
  while (!u) u = Math.random()
  while (!v) v = Math.random()
  return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v)
}

// 0. The ForgeDock mark, sampled from the logo's alpha and brightness.
export function logoShape(img, N) {
  const S = 220
  const c = document.createElement('canvas')
  c.width = c.height = S
  const ctx = c.getContext('2d', { willReadFrequently: true })
  ctx.drawImage(img, 0, 0, S, S)
  const d = ctx.getImageData(0, 0, S, S).data
  const px = []
  for (let y = 0; y < S; y++)
    for (let x = 0; x < S; x++) {
      const i = (y * S + x) * 4
      if (d[i + 3] > 110) px.push(x, y)
    }
  const out = new Float32Array(N * 3)
  const scale = 3.5
  for (let i = 0; i < N; i++) {
    const k = (Math.floor(Math.random() * (px.length / 2)) * 2) | 0
    const x = (px[k] + Math.random()) / S - 0.5
    const y = (px[k + 1] + Math.random()) / S - 0.5
    out.set([x * scale, -y * scale, gauss() * 0.06], i * 3)
  }
  return out
}

// 1. A floating wall of issue cards: outline, title line, body lines, a status dot.
export function issuesShape(N) {
  const out = new Float32Array(N * 3)
  const cols = 4
  const rows = 3
  const w = 0.92
  const h = 0.58
  const gx = 0.16
  const gy = 0.16
  const W = cols * w + (cols - 1) * gx
  const H = rows * h + (rows - 1) * gy
  const cards = []
  for (let r = 0; r < rows; r++)
    for (let cI = 0; cI < cols; cI++) {
      const cx = -W / 2 + w / 2 + cI * (w + gx)
      const cy = H / 2 - h / 2 - r * (h + gy)
      cards.push({ cx, cy, cz: -0.35 * Math.abs(cI - 1.5) + rnd(-0.08, 0.08), lines: [rnd(0.45, 0.75), rnd(0.5, 0.9), rnd(0.35, 0.8), rnd(0.55, 0.85)] })
    }
  for (let i = 0; i < N; i++) {
    const cd = cards[i % cards.length]
    const t = Math.random()
    let x
    let y
    if (t < 0.36) {
      // outline
      const per = 2 * (w + h)
      let s = Math.random() * per
      if (s < w) (x = s - w / 2), (y = h / 2)
      else if ((s -= w) < h) (x = w / 2), (y = h / 2 - s)
      else if ((s -= h) < w) (x = w / 2 - s), (y = -h / 2)
      else (s -= w), (x = -w / 2), (y = -h / 2 + s)
    } else if (t < 0.93) {
      // text lines
      const li = Math.floor(Math.random() * 4)
      const len = cd.lines[li] * (w - 0.16)
      x = -w / 2 + 0.08 + Math.random() * len
      y = h / 2 - 0.12 - li * 0.11 - (li ? 0.03 : 0)
      y += gauss() * (li ? 0.006 : 0.01)
    } else {
      // status dot
      const a = Math.random() * Math.PI * 2
      const r = Math.sqrt(Math.random()) * 0.035
      x = w / 2 - 0.1 + Math.cos(a) * r
      y = h / 2 - 0.1 + Math.sin(a) * r
    }
    out.set([cd.cx + x, cd.cy + y, cd.cz + gauss() * 0.01], i * 3)
  }
  return out
}

// 2. Six lanes: thin streams across the full width with dense packets of work (the shader makes them flow).
export function lanesShape(N) {
  const out = new Float32Array(N * 3)
  const L = 6
  const packets = []
  for (let l = 0; l < L; l++) for (let p = 0; p < 3; p++) packets.push({ l, x: rnd(-6, 6), r: rnd(0.05, 0.11) })
  for (let i = 0; i < N; i++) {
    const t = Math.random()
    let l
    let x
    let dy = 0
    let dz = 0
    if (t < 0.72) {
      l = i % L
      x = rnd(-6, 6)
      dy = gauss() * 0.012
      dz = gauss() * 0.012
    } else {
      const p = packets[i % packets.length]
      l = p.l
      x = p.x + gauss() * p.r * 1.6
      dy = gauss() * p.r * 0.5
      dz = gauss() * p.r * 0.5
    }
    const y = -1.35 + l * 0.54
    const z = l % 2 ? -0.5 : 0.25
    out.set([x, y + dy, z + dz], i * 3)
  }
  return out
}

// 3. The frozen contract: a crystalline lattice (icosahedron shell + octahedron core, nodes at vertices).
export function latticeShape(N) {
  const segs = []
  const addEdges = (geo) => {
    const e = new THREE.EdgesGeometry(geo).attributes.position.array
    for (let i = 0; i < e.length; i += 6) segs.push([e[i], e[i + 1], e[i + 2], e[i + 3], e[i + 4], e[i + 5]])
  }
  addEdges(new THREE.IcosahedronGeometry(1.8, 0))
  addEdges(new THREE.OctahedronGeometry(0.85, 0))
  const lens = segs.map((s) => Math.hypot(s[3] - s[0], s[4] - s[1], s[5] - s[2]))
  const total = lens.reduce((a, b) => a + b, 0)
  const out = new Float32Array(N * 3)
  for (let i = 0; i < N; i++) {
    let r = Math.random() * total
    let k = 0
    while (r > lens[k]) r -= lens[k++]
    const s = segs[k]
    const node = Math.random() < 0.16
    const t = node ? (Math.random() < 0.5 ? 0 : 1) : r / lens[k]
    const j = node ? 0.05 : 0.006
    out.set([s[0] + (s[3] - s[0]) * t + gauss() * j, s[1] + (s[4] - s[1]) * t + gauss() * j, s[2] + (s[5] - s[2]) * t + gauss() * j], i * 3)
  }
  return out
}

// 4. Review: a sphere shell (fibonacci) with a faint inner core; the shader sweeps a scan line over it.
export function sphereShape(N) {
  const out = new Float32Array(N * 3)
  const shell = Math.floor(N * 0.86)
  const ga = Math.PI * (3 - Math.sqrt(5))
  for (let i = 0; i < shell; i++) {
    const y = 1 - (i / (shell - 1)) * 2
    const r = Math.sqrt(1 - y * y)
    const th = ga * i
    const R = 1.85 + gauss() * 0.01
    out.set([Math.cos(th) * r * R, y * R, Math.sin(th) * r * R], i * 3)
  }
  for (let i = shell; i < N; i++) {
    const v = new THREE.Vector3(gauss(), gauss(), gauss()).normalize().multiplyScalar(Math.cbrt(Math.random()) * 0.9)
    out.set([v.x, v.y, v.z], i * 3)
  }
  return out
}

// 5. Merge: a trunk with branches leaving and rejoining it, commit nodes along the way.
export function mergeShape(N) {
  const out = new Float32Array(N * 3)
  const branches = []
  for (let k = 0; k < 6; k++) {
    const xs = -3.4 + k * 1.3 + rnd(-0.15, 0.15)
    branches.push({ xs, xe: xs + rnd(1.2, 2.1), a: (k % 2 ? -1 : 1) * rnd(0.55, 1.05), z: rnd(-0.4, 0.4) })
  }
  const S = 0.78
  for (let i = 0; i < N; i++) {
    const t = Math.random()
    let x
    let y
    let z = 0
    if (t < 0.34) {
      x = rnd(-3.9, 6.5)
      y = gauss() * 0.014
      z = gauss() * 0.014
    } else if (t < 0.86) {
      const b = branches[i % branches.length]
      const u = Math.random()
      x = b.xs + (b.xe - b.xs) * u
      y = b.a * Math.sin(Math.PI * u) + gauss() * 0.012
      z = b.z * Math.sin(Math.PI * u) + gauss() * 0.012
    } else {
      // commit nodes: on the branch apexes and along the trunk
      const b = branches[i % branches.length]
      const onTrunk = Math.random() < 0.5
      const u = onTrunk ? 0 : Math.random() < 0.5 ? 0.5 : 0.25
      x = (onTrunk ? b.xe : b.xs + (b.xe - b.xs) * u) + gauss() * 0.035
      y = (onTrunk ? 0 : b.a * Math.sin(Math.PI * u)) + gauss() * 0.035
      z = (onTrunk ? 0 : b.z * Math.sin(Math.PI * u)) + gauss() * 0.035
    }
    out.set([x * S, y * S, z * S], i * 3)
  }
  return out
}

// 6. The dock: two rings and a slow spiral disc that frames the closing call to action.
export function dockShape(N) {
  const out = new Float32Array(N * 3)
  for (let i = 0; i < N; i++) {
    const t = Math.random()
    let x
    let y
    let z
    if (t < 0.38) {
      const a = Math.random() * Math.PI * 2
      const r = 2.45 + gauss() * 0.025
      ;(x = Math.cos(a) * r), (y = Math.sin(a) * r), (z = gauss() * 0.025)
    } else if (t < 0.52) {
      const a = Math.random() * Math.PI * 2
      const r = 2.85 + gauss() * 0.01
      ;(x = Math.cos(a) * r), (y = Math.sin(a) * r * 0.98), (z = gauss() * 0.01)
    } else {
      const arm = i % 3
      const u = Math.pow(Math.random(), 0.7)
      const r = 0.25 + u * 2.0
      const a = arm * ((Math.PI * 2) / 3) + Math.log(r + 0.2) * 2.6 + gauss() * 0.16
      ;(x = Math.cos(a) * r), (y = Math.sin(a) * r), (z = gauss() * 0.05 * (1 - u))
    }
    out.set([x, y, z], i * 3)
  }
  return out
}

// Intro: a wide, shallow cloud the particles fly in from.
export function startShape(N) {
  const out = new Float32Array(N * 3)
  for (let i = 0; i < N; i++) {
    const v = new THREE.Vector3(gauss(), gauss(), gauss()).normalize().multiplyScalar(6 + Math.random() * 8)
    out.set([v.x, v.y * 0.6, v.z - 4], i * 3)
  }
  return out
}

// 1b. Intake vortex. Stored as POLAR params (r0, theta0, h); the shader spins them inward over time.
// Clusters are dense issue "packets"; their params are exported so HTML labels can track them.
export const VORTEX = { R: 2.25, rMin: 0.16, speed: 0.16, spin: 0.22, tilt: -1.05 }
export const VORTEX_CLUSTERS = Array.from({ length: 9 }, (_, k) => ({ r0: 0.45 + (k / 9) * 1.75, th0: k * 2.399, size: 0.06 + (k % 3) * 0.02 }))
export function vortexShape(N) {
  const out = new Float32Array(N * 3)
  for (let i = 0; i < N; i++) {
    let r0
    let th
    let h
    if (Math.random() < 0.16) {
      const c = VORTEX_CLUSTERS[i % VORTEX_CLUSTERS.length]
      r0 = c.r0 + gauss() * c.size * 0.6
      th = c.th0 + (gauss() * c.size) / Math.max(0.4, c.r0)
      h = gauss() * c.size * 0.5
    } else {
      const arm = i % 4
      r0 = rnd(VORTEX.rMin, VORTEX.R)
      th = arm * (Math.PI / 2) + Math.log(r0 + 0.25) * 2.2 + gauss() * 0.28
      h = gauss() * 0.03
    }
    out.set([r0, th, h], i * 3)
  }
  return out
}

// 3b. The frozen contract: a perfect cubic crystal grid (lines + bright nodes).
export function gridShape(N) {
  const out = new Float32Array(N * 3)
  const n = 7
  const sp = 0.34
  const half = ((n - 1) * sp) / 2
  const idx = () => Math.floor(Math.random() * n) * sp - half
  for (let i = 0; i < N; i++) {
    let x
    let y
    let z
    if (Math.random() < 0.58) {
      const along = Math.random() * 2 * half - half
      const ax = Math.floor(Math.random() * 3)
      const a = idx()
      const b = idx()
      ;[x, y, z] = ax === 0 ? [along, a, b] : ax === 1 ? [a, along, b] : [a, b, along]
      x += gauss() * 0.004
      y += gauss() * 0.004
      z += gauss() * 0.004
    } else {
      x = idx() + gauss() * 0.014
      y = idx() + gauss() * 0.014
      z = idx() + gauss() * 0.014
    }
    out.set([x, y, z], i * 3)
  }
  return out
}
