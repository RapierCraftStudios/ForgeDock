// The one WebGL scene behind the whole page: N particles morphing between seven formations.
import * as THREE from 'three'
import { EffectComposer } from 'three/examples/jsm/postprocessing/EffectComposer.js'
import { RenderPass } from 'three/examples/jsm/postprocessing/RenderPass.js'
import { UnrealBloomPass } from 'three/examples/jsm/postprocessing/UnrealBloomPass.js'
import { ShaderPass } from 'three/examples/jsm/postprocessing/ShaderPass.js'
import { OutputPass } from 'three/examples/jsm/postprocessing/OutputPass.js'
import { logoShape, vortexShape, lanesShape, gridShape, sphereShape, mergeShape, dockShape, startShape, VORTEX, VORTEX_CLUSTERS } from './shapes.js'

const NOISE = /* glsl */ `
vec3 mod289(vec3 x){return x-floor(x*(1.0/289.0))*289.0;}
vec4 mod289(vec4 x){return x-floor(x*(1.0/289.0))*289.0;}
vec4 permute(vec4 x){return mod289(((x*34.0)+10.0)*x);}
vec4 taylorInvSqrt(vec4 r){return 1.79284291400159-0.85373472095314*r;}
float snoise(vec3 v){
  const vec2 C=vec2(1.0/6.0,1.0/3.0); const vec4 D=vec4(0.0,0.5,1.0,2.0);
  vec3 i=floor(v+dot(v,C.yyy)); vec3 x0=v-i+dot(i,C.xxx);
  vec3 g=step(x0.yzx,x0.xyz); vec3 l=1.0-g; vec3 i1=min(g.xyz,l.zxy); vec3 i2=max(g.xyz,l.zxy);
  vec3 x1=x0-i1+C.xxx; vec3 x2=x0-i2+C.yyy; vec3 x3=x0-D.yyy;
  i=mod289(i);
  vec4 p=permute(permute(permute(i.z+vec4(0.0,i1.z,i2.z,1.0))+i.y+vec4(0.0,i1.y,i2.y,1.0))+i.x+vec4(0.0,i1.x,i2.x,1.0));
  float n_=0.142857142857; vec3 ns=n_*D.wyz-D.xzx;
  vec4 j=p-49.0*floor(p*ns.z*ns.z); vec4 x_=floor(j*ns.z); vec4 y_=floor(j-7.0*x_);
  vec4 x=x_*ns.x+ns.yyyy; vec4 y=y_*ns.x+ns.yyyy; vec4 h=1.0-abs(x)-abs(y);
  vec4 b0=vec4(x.xy,y.xy); vec4 b1=vec4(x.zw,y.zw);
  vec4 s0=floor(b0)*2.0+1.0; vec4 s1=floor(b1)*2.0+1.0; vec4 sh=-step(h,vec4(0.0));
  vec4 a0=b0.xzyw+s0.xzyw*sh.xxyy; vec4 a1=b1.xzyw+s1.xzyw*sh.zzww;
  vec3 p0=vec3(a0.xy,h.x); vec3 p1=vec3(a0.zw,h.y); vec3 p2=vec3(a1.xy,h.z); vec3 p3=vec3(a1.zw,h.w);
  vec4 norm=taylorInvSqrt(vec4(dot(p0,p0),dot(p1,p1),dot(p2,p2),dot(p3,p3)));
  p0*=norm.x; p1*=norm.y; p2*=norm.z; p3*=norm.w;
  vec4 m=max(0.5-vec4(dot(x0,x0),dot(x1,x1),dot(x2,x2),dot(x3,x3)),0.0); m=m*m;
  return 105.0*dot(m*m,vec4(dot(p0,x0),dot(p1,x1),dot(p2,x2),dot(p3,x3)));
}`

const VERT = /* glsl */ `
#define VR ${VORTEX.R.toFixed(3)}
#define VRMIN ${VORTEX.rMin.toFixed(3)}
#define VSPEED ${VORTEX.speed.toFixed(3)}
#define VSPIN ${VORTEX.spin.toFixed(3)}
#define VTILT ${VORTEX.tilt.toFixed(3)}
uniform float uTime, uStage, uIntro, uSize, uPR, uMorph, uScan, uRot, uHeat;
uniform vec2 uMouse;
attribute vec3 aS1, aS2, aS3, aS4, aS5, aS6, aStart;
attribute vec4 aRand;
varying vec3 vColor;
varying float vAlpha;
${NOISE}
mat2 rot(float a){ float c=cos(a), s=sin(a); return mat2(c,-s,s,c); }
float wt(float i){ return clamp(1.0 - abs(uStage - i), 0.0, 1.0); }
void main(){
  vec3 s0 = position, s1 = aS1, s2 = aS2, s3 = aS3, s4 = aS4, s5 = aS5, s6 = aS6;
  // lanes flow left to right, each stream at its own speed
  float sp = 0.35 + 0.5 * fract(s2.y * 3.7 + 0.3);
  s2.x = mod(s2.x + uTime * sp + 6.0, 12.0) - 6.0;
  // intake vortex: aS1 holds polar params; everything spirals inward and wraps at the rim
  float vr = VRMIN + mod(s1.x - VRMIN - uTime * VSPEED, VR - VRMIN);
  float vth = s1.y + uTime * VSPIN + 1.25 / (vr + 0.3);
  s1 = vec3(cos(vth) * vr, s1.z - 0.9 * exp(-vr * 1.6), sin(vth) * vr);
  s1.yz = rot(VTILT) * s1.yz;
  float vfade = smoothstep(VR, VR - 0.45, vr) * smoothstep(VRMIN, VRMIN + 0.3, vr);
  // frozen contract: slow, precise, isometric
  s3.xz = rot(uRot * 0.3 + 0.785) * s3.xz; s3.yz = rot(0.6) * s3.yz;
  s4.xz = rot(uRot * 0.6) * s4.xz;
  s6.xy = rot(uRot * 0.25) * s6.xy;
  float w0 = wt(0.), w1 = wt(1.), w2 = wt(2.), w3 = wt(3.), w4 = wt(4.), w5 = wt(5.), w6 = wt(6.);

  // ---- choreographed transitions: which pair, in what order, along what path ----
  float k = floor(clamp(uStage, 0.0, 5.999));
  float f = clamp(uStage - k, 0.0, 1.0);
  vec3 A = k < 0.5 ? s0 : k < 1.5 ? s1 : k < 2.5 ? s2 : k < 3.5 ? s3 : k < 4.5 ? s4 : s5;
  vec3 B = k < 0.5 ? s1 : k < 1.5 ? s2 : k < 2.5 ? s3 : k < 3.5 ? s4 : k < 4.5 ? s5 : s6;
  float ord;
  if (k < 0.5) ord = 1.0 - smoothstep(-1.8, 1.8, s0.y);            // mark: bottom first, like sparks
  else if (k < 1.5) ord = 1.0 - clamp((vr - VRMIN) / (VR - VRMIN), 0.0, 1.0); // vortex: rim first
  else if (k < 2.5) ord = clamp((A.x + 6.0) / 12.0, 0.0, 1.0);     // lanes: left to right
  else if (k < 3.5) ord = clamp(length(A) / 2.2, 0.0, 1.0);        // crystal: core first
  else if (k < 4.5) ord = clamp((B.x + 5.0) / 10.0, 0.0, 1.0);     // sphere: unspools along x
  else ord = aRand.y;
  ord = mix(ord, aRand.y, 0.25);
  float t = smoothstep(ord * 0.5, ord * 0.5 + 0.5, f);
  float te = t * t * (3.0 - 2.0 * t);
  float arc = sin(3.14159265 * t);
  vec3 p = mix(A, B, te);
  vec3 q = p * 0.45 + vec3(0.0, 0.0, uTime * 0.12);
  vec3 n = vec3(snoise(q), snoise(q + vec3(17.1, 3.2, 9.7)), snoise(q + vec3(5.3, 11.8, 2.1)));
  if (k < 0.5) {
    p.y += arc * (1.1 + aRand.x * 1.8);
    p.xz += n.xz * arc * 0.9;
  } else if (k < 1.5) {
    p.x += arc * (aRand.x - 0.5) * 5.0;
    p.y *= 1.0 - 0.6 * arc;
  } else if (k < 2.5) {
    p *= 1.0 - 0.6 * arc;
    p += n * arc * 0.25;
  } else if (k < 3.5) {
    p.xz = rot(arc * 2.4 * (aRand.x > 0.5 ? 1.0 : -1.0)) * p.xz;
  } else if (k < 4.5) {
    p.y += sin(p.x * 2.0 + uTime) * 0.7 * arc;
    p.z += cos(p.x * 2.0) * 0.7 * arc;
  } else {
    p.xy = rot(arc * 3.0 * (1.0 - clamp(length(p.xy) / 4.0, 0.0, 1.0))) * p.xy;
  }
  float flight = arc;
  // the mark and the frozen contract stay still; a faint shimmer elsewhere
  float calm = (1.0 - 0.9 * w0) * (1.0 - 0.97 * w3);
  p += n * 0.035 * calm;

  // intro: fly in from a wide cloud, staggered
  float it = clamp(uIntro * 1.5 - aRand.y * 0.5, 0.0, 1.0);
  it = 1.0 - pow(1.0 - it, 3.0);
  p = mix(aStart, p, it);


  vec4 mv = modelViewMatrix * vec4(p, 1.0);
  gl_Position = projectionMatrix * mv;

  float hot = step(aRand.x, 0.05);
  float size = uSize * (0.4 + aRand.z * 0.8) * (1.0 + hot * 1.1);
  gl_PointSize = size * uPR * (7.0 / -mv.z);

  vec3 steel = mix(vec3(0.36, 0.34, 0.31), vec3(0.93, 0.90, 0.85), aRand.w);
  vec3 ember = vec3(1.0, 0.40, 0.14);
  vec3 c = mix(steel, ember * 1.3, hot);

  // the mark: lit from the top-left like brushed steel
  c *= mix(1.0, 0.75 + 0.5 * smoothstep(-1.6, 1.6, s0.y - s0.x * 0.4), w0);
  // ignition: the mark glows red-hot from the bottom up, then cools
  float heatUp = uHeat * smoothstep(1.9, -1.9, s0.y - uHeat * 3.0);
  c += vec3(1.0, 0.45, 0.12) * heatUp * 1.4 * w0 * (0.5 + aRand.z);

  // lanes: packet heads glow
  c += ember * 0.9 * step(0.975, fract(aRand.w * 17.0)) * w2;

  // review: a scan line sweeps down; flagged points are red below it, green once it has passed
  float band = smoothstep(0.16, 0.0, abs(s4.y - uScan));
  float flagged = step(aRand.y, 0.03);
  vec3 failC = vec3(1.0, 0.36, 0.30), okC = vec3(0.30, 0.85, 0.56);
  vec3 rc = c + ember * band * 1.6;
  rc = mix(rc, mix(failC * 1.4, okC * 1.3, step(uScan, s4.y)), flagged);
  c = mix(c, rc, w4);

  // merge: commit pulses travel along the trunk and branches
  float pulse = smoothstep(0.94, 1.0, sin(s5.x * 1.6 - uTime * 2.2));
  c += ember * pulse * 1.3 * w5;

  // contract: cold steel, a few hot nodes
  c = mix(c, mix(c * vec3(0.92, 0.96, 1.05), ember * 1.4, step(0.965, aRand.x)), w3);

  // particles in flight between formations run ember-hot
  c += ember * flight * (0.35 + 0.6 * aRand.x);
  vColor = c;
  vAlpha = mix(0.16 + 0.3 * aRand.z, 0.95, hot) * (0.25 + 0.75 * it) * mix(1.0, vfade, w1);
}`

const FRAG = /* glsl */ `
varying vec3 vColor;
varying float vAlpha;
void main(){
  float d = length(gl_PointCoord - 0.5);
  float a = smoothstep(0.5, 0.05, d) * vAlpha;
  if (a < 0.01) discard;
  gl_FragColor = vec4(vColor, a);
}`

const EMBER_VERT = /* glsl */ `
uniform float uTime, uETime, uPR, uAmt, uSpread, uBoost;
uniform vec2 uMouse;
attribute vec4 aSeed;
varying float vLife;
varying float vFlick;
void main(){
  float speed = 0.07 + aSeed.y * 0.09;
  float life = fract(aSeed.w + uETime * speed);
  vec3 p;
  p.x = (aSeed.x - 0.5) * uSpread;
  p.y = -1.75 + (aSeed.z - 0.5) * 0.9 + life * 4.8;
  p.z = (aSeed.z - 0.5) * 1.6;
  p.x += sin(uTime * (0.8 + aSeed.y) + aSeed.z * 30.0 + life * 5.0) * 0.32 * life;
  p.z += cos(uTime * 0.7 + aSeed.x * 20.0) * 0.2 * life;
  // the cursor stirs the embers
  vec2 d = p.xy - uMouse;
  float md = length(d);
  p.xy += (d / (md + 1e-4)) * smoothstep(1.3, 0.0, md) * 0.7;
  p.x += smoothstep(1.3, 0.0, md) * sin(uTime * 3.0 + aSeed.x * 40.0) * 0.15;
  vec4 mv = modelViewMatrix * vec4(p, 1.0);
  gl_Position = projectionMatrix * mv;
  vLife = life;
  vFlick = 0.55 + 0.45 * sin(uTime * (9.0 + aSeed.y * 14.0) + aSeed.x * 100.0);
  gl_PointSize = (1.6 + aSeed.y * 4.2) * (1.0 + uBoost * 0.8) * pow(1.0 - life, 0.7) * smoothstep(0.0, 0.18, life) * uPR * (7.0 / -mv.z) * (uAmt > 0.0 ? 1.0 : 0.0);
}`
const EMBER_FRAG = /* glsl */ `
uniform float uAmt;
varying float vLife;
varying float vFlick;
void main(){
  float d = length(gl_PointCoord - 0.5);
  float a = smoothstep(0.5, 0.0, d);
  vec3 hot = vec3(1.0, 0.92, 0.72), mid = vec3(1.0, 0.45, 0.12), cold = vec3(0.55, 0.08, 0.02);
  vec3 col = vLife < 0.35 ? mix(hot, mid, vLife / 0.35) : mix(mid, cold, (vLife - 0.35) / 0.65);
  float alpha = a * vFlick * smoothstep(0.0, 0.15, vLife) * (1.0 - smoothstep(0.75, 1.0, vLife)) * uAmt;
  if (alpha < 0.01) discard;
  gl_FragColor = vec4(col * 1.6, alpha);
}`

const FINAL = {
  uniforms: { tDiffuse: { value: null }, uTime: { value: 0 }, uRes: { value: new THREE.Vector2(1, 1) }, uCA: { value: 0.0015 } },
  vertexShader: `varying vec2 vUv; void main(){ vUv = uv; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }`,
  fragmentShader: /* glsl */ `
    uniform sampler2D tDiffuse; uniform float uTime, uCA; uniform vec2 uRes; varying vec2 vUv;
    float hash(vec2 p){ return fract(sin(dot(p, vec2(12.9898, 78.233))) * 43758.5453); }
    void main(){
      vec2 dir = vUv - 0.5;
      float r = texture2D(tDiffuse, vUv + dir * uCA).r;
      float g = texture2D(tDiffuse, vUv).g;
      float b = texture2D(tDiffuse, vUv - dir * uCA).b;
      vec3 col = vec3(r, g, b);
      float vig = smoothstep(1.05, 0.25, length(dir * vec2(1.0, 0.85)));
      col *= mix(0.45, 1.0, vig);
      col *= 1.0 + (hash(vUv * uRes + fract(uTime) * 100.0) - 0.5) * 0.12;
      col = max(col - 0.012, 0.0) * 1.012;
      gl_FragColor = vec4(col, 1.0);
    }`,
}

// Per-stage framing: where the formation sits (x, y) and how far the camera is.
const FRAME_DESK = [
  [1.75, 0.05, 7.0],
  [2.05, -0.05, 7.8],
  [0.6, 0.0, 6.6],
  [-2.45, 0.0, 7.2],
  [1.8, 0.0, 6.9],
  [4.6, 0.55, 10.5],
  [-3.5, 0.0, 8.4],
]
const FRAME_MOB = [
  [0, 1.25, 11.5],
  [0, 1.1, 11.5],
  [0, 1.0, 9.5],
  [0, 1.15, 10.5],
  [0, 1.15, 10.5],
  [0, 1.0, 11.5],
  [0, 0.0, 11.5],
]

export async function createScene(canvas, { reduced = false, onProgress = () => {}, onFrame = () => {} } = {}) {
  const mobile = window.innerWidth < 760
  const N = mobile ? 26000 : 64000
  const renderer = new THREE.WebGLRenderer({ canvas, antialias: false, alpha: false, powerPreference: 'high-performance' })
  const PR = Math.min(window.devicePixelRatio || 1, mobile ? 1.5 : 2)
  renderer.setPixelRatio(PR)
  renderer.setClearColor(0x0a0908, 1)

  const scene = new THREE.Scene()
  const camera = new THREE.PerspectiveCamera(35, 1, 0.1, 100)
  camera.position.set(0, 0, 7)

  const img = await new Promise((res, rej) => {
    const i = new Image()
    i.onload = () => res(i)
    i.onerror = rej
    i.src = '/mark.png'
  })
  onProgress(0.2)
  const shapes = [logoShape(img, N)]
  const gens = [vortexShape, lanesShape, gridShape, sphereShape, mergeShape, dockShape]
  for (let k = 0; k < gens.length; k++) {
    shapes.push(gens[k](N))
    onProgress(0.2 + ((k + 1) / gens.length) * 0.7)
    await new Promise((r) => setTimeout(r, 0))
  }
  const rand = new Float32Array(N * 4)
  for (let i = 0; i < rand.length; i++) rand[i] = Math.random()

  const geo = new THREE.BufferGeometry()
  geo.setAttribute('position', new THREE.BufferAttribute(shapes[0], 3))
  for (let k = 1; k < 7; k++) geo.setAttribute(`aS${k}`, new THREE.BufferAttribute(shapes[k], 3))
  geo.setAttribute('aStart', new THREE.BufferAttribute(startShape(N), 3))
  geo.setAttribute('aRand', new THREE.BufferAttribute(rand, 4))
  geo.boundingSphere = new THREE.Sphere(new THREE.Vector3(), 50)

  const U = {
    uTime: { value: 0 },
    uStage: { value: 0 },
    uIntro: { value: reduced ? 1 : 0 },
    uSize: { value: mobile ? 2.0 : 1.7 },
    uPR: { value: PR },
    uMorph: { value: 1.25 },
    uHeat: { value: 0 },
    uScan: { value: 0 },
    uRot: { value: 0 },
    uMouse: { value: new THREE.Vector2(99, 99) },
  }
  // embers: their own small particle system above the field
  const M = mobile ? 900 : 2600
  const eSeed = new Float32Array(M * 4)
  for (let i = 0; i < eSeed.length; i++) eSeed[i] = Math.random()
  const eGeo = new THREE.BufferGeometry()
  eGeo.setAttribute('position', new THREE.BufferAttribute(new Float32Array(M * 3), 3))
  eGeo.setAttribute('aSeed', new THREE.BufferAttribute(eSeed, 4))
  eGeo.boundingSphere = new THREE.Sphere(new THREE.Vector3(), 50)
  const EU = { uTime: U.uTime, uETime: { value: 0 }, uBoost: { value: 0 }, uPR: U.uPR, uMouse: U.uMouse, uAmt: { value: 0 }, uSpread: { value: 3.4 } }
  let ignitedAt = -10
  const embers = new THREE.Points(eGeo, new THREE.ShaderMaterial({ uniforms: EU, vertexShader: EMBER_VERT, fragmentShader: EMBER_FRAG, transparent: true, depthWrite: false, blending: THREE.AdditiveBlending }))

  const mat = new THREE.ShaderMaterial({ uniforms: U, vertexShader: VERT, fragmentShader: FRAG, transparent: true, depthWrite: false, blending: THREE.AdditiveBlending })
  const points = new THREE.Points(geo, mat)
  const group = new THREE.Group()
  group.add(points)
  group.add(embers)
  scene.add(group)

  const composer = new EffectComposer(renderer)
  composer.addPass(new RenderPass(scene, camera))
  const bloom = new UnrealBloomPass(new THREE.Vector2(1, 1), 0.7, 0.45, 0.32)
  composer.addPass(bloom)
  const finalPass = new ShaderPass(FINAL)
  composer.addPass(finalPass)
  composer.addPass(new OutputPass())

  // state
  let stageTarget = 0
  let stage = 0
  let introStart = -1
  const mouse = { x: 0, y: 0, tx: 0, ty: 0, wx: 99, wy: 99 }
  const clock = new THREE.Clock()
  let running = false
  let raf = 0
  let lowQ = false
  let frames = 0
  let acc = 0
  const ray = new THREE.Raycaster()
  const plane = new THREE.Plane(new THREE.Vector3(0, 0, 1), 0)
  const hit = new THREE.Vector3()
  const ndc = new THREE.Vector2()

  function frameFor(s) {
    const F = window.innerWidth < 760 ? FRAME_MOB : FRAME_DESK
    const i = Math.max(0, Math.min(5, Math.floor(s)))
    const t = Math.min(1, Math.max(0, s - i))
    const e = t * t * (3 - 2 * t)
    const a = F[i]
    const b = F[Math.min(6, i + 1)]
    return [a[0] + (b[0] - a[0]) * e, a[1] + (b[1] - a[1]) * e, a[2] + (b[2] - a[2]) * e]
  }

  // screen positions of the vortex clusters (mirrors the shader's spiral)
  const tmp = new THREE.Vector3()
  function vortexLabels(t) {
    const w1 = Math.max(0, 1 - Math.abs(stage - 1))
    if (w1 <= 0.01) return null
    const { R, rMin, speed, spin, tilt } = VORTEX
    const ct = Math.cos(tilt)
    const st = Math.sin(tilt)
    return VORTEX_CLUSTERS.map((c) => {
      const span = R - rMin
      const vr = rMin + ((((c.r0 - rMin - t * speed) % span) + span) % span)
      const th = c.th0 + t * spin + 1.25 / (vr + 0.3)
      const x = Math.cos(th) * vr
      const y0 = -0.9 * Math.exp(-vr * 1.6)
      const z0 = Math.sin(th) * vr
      tmp.set(x, ct * y0 + st * z0, -st * y0 + ct * z0).applyMatrix4(group.matrixWorld).project(camera)
      const fade = Math.min(1, Math.max(0, (R - vr) / 0.45)) * Math.min(1, Math.max(0, (vr - rMin - 0.35) / 0.4))
      return { x: (tmp.x * 0.5 + 0.5) * window.innerWidth, y: (-tmp.y * 0.5 + 0.5) * window.innerHeight, a: fade * w1 * w1 }
    })
  }

  function resize() {
    const w = window.innerWidth
    const h = window.innerHeight
    renderer.setSize(w, h, false)
    composer.setSize(w, h)
    bloom.resolution.set(w, h)
    finalPass.uniforms.uRes.value.set(w, h)
    camera.aspect = w / h
    camera.updateProjectionMatrix()
  }
  function onMove(e) {
    mouse.tx = (e.clientX / window.innerWidth) * 2 - 1
    mouse.ty = -(e.clientY / window.innerHeight) * 2 + 1
    ndc.set(mouse.tx, mouse.ty)
    ray.setFromCamera(ndc, camera)
    if (ray.ray.intersectPlane(plane, hit)) {
      mouse.wx = hit.x - group.position.x
      mouse.wy = hit.y - group.position.y
    }
  }

  function render() {
    const dt = Math.min(clock.getDelta(), 0.05)
    const t = clock.elapsedTime
    if (introStart < 0) introStart = t
    if (!reduced) U.uIntro.value = Math.min(1, (t - introStart) / 2.6)
    stage += (stageTarget - stage) * (reduced ? 1 : 1 - Math.pow(0.0025, dt))
    U.uStage.value = stage
    U.uTime.value = reduced ? 3 : t
    U.uRot.value = reduced ? 0.4 : t * 0.16
    U.uScan.value = 2.1 - ((t * 0.75) % 4.6)
    U.uMouse.value.set(mouse.wx, mouse.wy)
    // embers: full on the mark, a faint drift elsewhere, wider once the mark is gone
    const heroW = Math.max(0, 1 - stage)
    const since = t - ignitedAt
    const boost = since < 0 ? 0 : Math.max(0, 1 - since / 2.4) ** 2
    EU.uBoost.value = boost
    EU.uETime.value += dt * (1 + boost * 6)
    U.uHeat.value = since < 0 ? 0 : Math.max(0, Math.sin(Math.min(1, since / 2.8) * Math.PI)) * heroW
    EU.uAmt.value = (0.22 + 0.78 * heroW) * Math.min(1, U.uIntro.value * 1.5) + boost * 0.8
    EU.uSpread.value = 3.4 + (1 - heroW) * 7
    mouse.x += (mouse.tx - mouse.x) * 0.05
    mouse.y += (mouse.ty - mouse.y) * 0.05
    const [fx, fy, fz] = frameFor(stage)
    group.position.set(fx, fy, 0)
    group.rotation.y = mouse.x * 0.12
    group.rotation.x = -mouse.y * 0.08
    camera.position.set(mouse.x * 0.25, mouse.y * 0.18, fz)
    camera.lookAt(fx * 0.35, fy * 0.35, 0)
    finalPass.uniforms.uTime.value = t

    if (!lowQ && frames < 120) {
      frames++
      acc += dt
      if (frames === 120 && acc / 120 > 1 / 32) {
        lowQ = true
        renderer.setPixelRatio(1)
        U.uPR.value = 1
        resize()
      }
    }
    group.updateMatrixWorld()
    onFrame({ stage, labels: vortexLabels(reduced ? 3 : t) })
    if (lowQ) renderer.render(scene, camera)
    else composer.render()
    if (running) raf = requestAnimationFrame(render)
  }

  resize()
  window.addEventListener('resize', resize)
  window.addEventListener('pointermove', onMove, { passive: true })
  onProgress(1)

  return {
    setStage(s) {
      stageTarget = s
      if (reduced) render()
    },
    start() {
      if (running) return
      running = true
      clock.getDelta()
      raf = requestAnimationFrame(render)
    },
    stop() {
      running = false
      cancelAnimationFrame(raf)
    },
    renderOnce: render,
    ignite() {
      ignitedAt = clock.elapsedTime
    },
  }
}
