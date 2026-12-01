// forgedock.io hero: a molten core inside a wire cage, orbited by "lanes" (rings) that carry
// glowing beads (issues), with a spark storm rising off the core. Rendered with bloom.
// Client-only: imported dynamically from Landing.vue's onMounted.
import * as THREE from 'three'
import { EffectComposer } from 'three/examples/jsm/postprocessing/EffectComposer.js'
import { RenderPass } from 'three/examples/jsm/postprocessing/RenderPass.js'
import { UnrealBloomPass } from 'three/examples/jsm/postprocessing/UnrealBloomPass.js'
import { OutputPass } from 'three/examples/jsm/postprocessing/OutputPass.js'

// Ashima/stegu 3D simplex noise (MIT).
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

export function createForgeScene(canvas, { reducedMotion = false } = {}) {
  const renderer = new THREE.WebGLRenderer({ canvas, antialias: false, powerPreference: 'high-performance' })
  const dpr = Math.min(window.devicePixelRatio || 1, window.innerWidth < 700 ? 1.25 : 1.75)
  renderer.setPixelRatio(dpr)
  renderer.setClearColor(0x07080c, 1)
  renderer.toneMapping = THREE.ACESFilmicToneMapping
  renderer.toneMappingExposure = 1.05

  const scene = new THREE.Scene()
  scene.fog = new THREE.FogExp2(0x07080c, 0.03)
  const camera = new THREE.PerspectiveCamera(38, 1, 0.1, 100)
  camera.position.set(0, 0, 9.5)

  const root = new THREE.Group()
  scene.add(root)

  // --- Molten core ------------------------------------------------------------------------
  const coreU = { uTime: { value: 0 }, uHeat: { value: 1 } }
  const core = new THREE.Mesh(
    new THREE.IcosahedronGeometry(1.35, 48),
    new THREE.ShaderMaterial({
      uniforms: coreU,
      vertexShader: /* glsl */ `
        uniform float uTime; varying float vN; varying vec3 vNormalV; varying vec3 vViewPos;
        ${NOISE}
        void main(){
          float n = snoise(normal*1.6 + vec3(0.0, uTime*0.18, uTime*0.07));
          float n2 = snoise(normal*4.0 - vec3(uTime*0.25));
          vN = n*0.7 + n2*0.3;
          vec3 p = position + normal * (vN*0.16);
          vec4 mv = modelViewMatrix * vec4(p,1.0);
          vViewPos = -mv.xyz; vNormalV = normalize(normalMatrix*normal);
          gl_Position = projectionMatrix * mv;
        }`,
      fragmentShader: /* glsl */ `
        uniform float uHeat; varying float vN; varying vec3 vNormalV; varying vec3 vViewPos;
        void main(){
          float fres = pow(1.0 - max(dot(normalize(vViewPos), vNormalV), 0.0), 2.2);
          // Crust vs. glowing cracks: thin bright bands where the noise crosses zero.
          float crack = 1.0 - smoothstep(0.0, 0.11, abs(vN));
          vec3 crust = mix(vec3(0.035,0.03,0.035), vec3(0.16,0.05,0.02), smoothstep(-0.6,0.6,vN));
          vec3 lava = mix(vec3(1.0,0.32,0.05), vec3(1.0,0.78,0.3), crack);
          vec3 col = mix(crust, lava*1.7*uHeat, crack);
          col += vec3(1.0,0.34,0.06) * fres * 0.9 * uHeat;
          gl_FragColor = vec4(col, 1.0);
        }`,
    }),
  )
  root.add(core)

  // --- Wire cage (the dock) -------------------------------------------------------------
  const cage = new THREE.LineSegments(
    new THREE.EdgesGeometry(new THREE.IcosahedronGeometry(2.15, 1)),
    new THREE.LineBasicMaterial({ color: 0xff7a2a, transparent: true, opacity: 0.22 }),
  )
  root.add(cage)

  // --- Lanes: tilted rings, each carrying beads (issues) ---------------------------------
  const lanes = new THREE.Group()
  root.add(lanes)
  const LANES = 6
  const beadGeo = new THREE.SphereGeometry(0.055, 12, 12)
  const ringMat = new THREE.MeshBasicMaterial({ color: 0xff8a3d, transparent: true, opacity: 0.28 })
  const laneData = []
  for (let i = 0; i < LANES; i++) {
    const r = 2.7 + i * 0.32
    const ring = new THREE.Mesh(new THREE.TorusGeometry(r, 0.006, 6, 220), ringMat)
    const pivot = new THREE.Group()
    pivot.rotation.set(Math.PI / 2 + (i - 2.5) * 0.22, (i * Math.PI) / LANES, (i % 2 ? 1 : -1) * 0.25)
    pivot.add(ring)
    const beads = []
    const count = 2 + (i % 3)
    for (let b = 0; b < count; b++) {
      const done = Math.random() < 0.35
      const bead = new THREE.Mesh(
        beadGeo,
        new THREE.MeshBasicMaterial({ color: done ? new THREE.Color(0x3ddc97).multiplyScalar(2.2) : new THREE.Color(0xffb020).multiplyScalar(3) }),
      )
      bead.userData = { a: (b / count) * Math.PI * 2 + Math.random(), r }
      pivot.add(bead)
      beads.push(bead)
    }
    lanes.add(pivot)
    laneData.push({ pivot, beads, speed: 0.12 + Math.random() * 0.16 * (i % 2 ? 1 : -1) })
  }

  // --- Spark storm (GPU-animated points) ---------------------------------------------------
  const N = window.innerWidth < 700 ? 1800 : 4200
  const seeds = new Float32Array(N * 4)
  for (let i = 0; i < N; i++) {
    const u = Math.random() * 2 - 1
    const th = Math.random() * Math.PI * 2
    const s = Math.sqrt(1 - u * u)
    seeds.set([s * Math.cos(th), u, s * Math.sin(th), Math.random()], i * 4)
  }
  const sparkGeo = new THREE.BufferGeometry()
  sparkGeo.setAttribute('position', new THREE.BufferAttribute(new Float32Array(N * 3), 3))
  sparkGeo.setAttribute('aSeed', new THREE.BufferAttribute(seeds, 4))
  const sparkU = { uTime: { value: 0 }, uSpeed: { value: 1 }, uPx: { value: dpr }, uAlpha: { value: 1 } }
  const sparks = new THREE.Points(
    sparkGeo,
    new THREE.ShaderMaterial({
      uniforms: sparkU,
      transparent: true,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
      vertexShader: /* glsl */ `
        attribute vec4 aSeed; uniform float uTime; uniform float uSpeed; uniform float uPx;
        varying float vLife;
        void main(){
          float life = fract(aSeed.w + uTime*0.11*uSpeed*(0.6+aSeed.w*0.8));
          vLife = life;
          vec3 dir = normalize(aSeed.xyz);
          float d = 1.4 + life*life*(3.5 + aSeed.w*4.0);
          vec3 p = dir*d;
          p.y += life*life*2.2;              // heat rises
          p.x += sin(life*6.0 + aSeed.w*30.0)*0.25*life;
          vec4 mv = modelViewMatrix*vec4(p,1.0);
          gl_PointSize = (1.0-life) * (10.0 + aSeed.w*14.0) * uPx / -mv.z;
          gl_Position = projectionMatrix*mv;
        }`,
      fragmentShader: /* glsl */ `
        uniform float uAlpha; varying float vLife;
        void main(){
          float d = length(gl_PointCoord-0.5);
          if(d>0.5) discard;
          float a = smoothstep(0.5,0.0,d) * (1.0-vLife) * uAlpha;
          vec3 col = mix(vec3(1.0,0.92,0.7), vec3(1.0,0.35,0.06), smoothstep(0.0,0.5,vLife));
          gl_FragColor = vec4(col*1.25, a*0.85);
        }`,
    }),
  )
  root.add(sparks)

  // --- Dust (static depth field) ------------------------------------------------------------
  const dustN = 900
  const dustPos = new Float32Array(dustN * 3)
  for (let i = 0; i < dustN; i++) dustPos.set([(Math.random() - 0.5) * 40, (Math.random() - 0.5) * 24, -Math.random() * 30], i * 3)
  const dustGeo = new THREE.BufferGeometry()
  dustGeo.setAttribute('position', new THREE.BufferAttribute(dustPos, 3))
  const dust = new THREE.Points(dustGeo, new THREE.PointsMaterial({ color: 0x8a6a55, size: 0.035, transparent: true, opacity: 0.55 }))
  scene.add(dust)

  // --- Post-processing ----------------------------------------------------------------------
  const composer = new EffectComposer(renderer)
  composer.addPass(new RenderPass(scene, camera))
  const bloom = new UnrealBloomPass(new THREE.Vector2(1, 1), 0.72, 0.5, 0.42)
  composer.addPass(bloom)
  composer.addPass(new OutputPass())

  // --- State / interaction -------------------------------------------------------------------
  let w = 1
  let h = 1
  let scroll = 0
  const mouse = { x: 0, y: 0, tx: 0, ty: 0 }
  let running = false
  let raf = 0
  // Adaptive quality: if the first ~90 frames average under 30 fps, drop bloom and render at 1x.
  let lowQuality = false
  let sampleFrames = 0
  let sampleTime = 0
  const clock = new THREE.Clock()

  function resize() {
    const r = canvas.parentElement.getBoundingClientRect()
    w = Math.max(1, r.width)
    h = Math.max(1, r.height)
    renderer.setSize(w, h, false)
    composer.setSize(w, h)
    bloom.resolution.set(w, h)
    camera.aspect = w / h
    // Keep the core framed on narrow screens; shift right on wide ones so copy has room.
    camera.fov = w < 700 ? 60 : 38
    root.position.x = w > 1000 ? 2.6 : 0
    root.position.y = w < 700 ? 2.6 : 0
    camera.updateProjectionMatrix()
  }

  function onPointer(e) {
    mouse.tx = (e.clientX / window.innerWidth) * 2 - 1
    mouse.ty = (e.clientY / window.innerHeight) * 2 - 1
  }

  function frame() {
    const dt = Math.min(clock.getDelta(), 0.05)
    const t = clock.elapsedTime
    mouse.x += (mouse.tx - mouse.x) * 0.04
    mouse.y += (mouse.ty - mouse.y) * 0.04

    coreU.uTime.value = t
    sparkU.uTime.value = t
    sparkU.uSpeed.value = 1 + scroll * 2.5
    sparkU.uAlpha.value = 1 - scroll * 0.6
    coreU.uHeat.value = 1 + scroll * 0.8

    core.rotation.y += dt * 0.08
    cage.rotation.y -= dt * 0.06
    cage.rotation.x += dt * 0.03
    for (const l of laneData) {
      for (const b of l.beads) {
        b.userData.a += dt * l.speed
        b.position.set(Math.cos(b.userData.a) * b.userData.r, Math.sin(b.userData.a) * b.userData.r, 0)
      }
      l.pivot.rotation.z += dt * 0.02
    }
    lanes.rotation.y = t * 0.03

    root.rotation.x = mouse.y * 0.18 + scroll * 0.6
    root.rotation.y = mouse.x * 0.3
    const s = 1 + scroll * 0.9
    root.scale.setScalar(s)
    camera.position.z = 9.5 - scroll * 3.2
    camera.position.y = -mouse.y * 0.25
    camera.position.x = mouse.x * 0.35
    camera.lookAt(root.position.x * 0.6, root.position.y * 0.5, 0)
    dust.position.y = scroll * 2

    if (!lowQuality && running && sampleFrames < 90) {
      sampleFrames++
      sampleTime += dt
      if (sampleFrames === 90 && sampleTime / 90 > 1 / 30) {
        lowQuality = true
        renderer.setPixelRatio(1)
        resize()
      }
    }
    if (lowQuality) renderer.render(scene, camera)
    else composer.render()
    if (running) raf = requestAnimationFrame(frame)
  }

  function start() {
    if (running || reducedMotion) return
    running = true
    clock.getDelta()
    raf = requestAnimationFrame(frame)
  }
  function stop() {
    running = false
    cancelAnimationFrame(raf)
  }

  resize()
  window.addEventListener('resize', resize)
  window.addEventListener('pointermove', onPointer, { passive: true })
  // First frame (also the only frame under reduced motion).
  clock.elapsedTime = 4
  frame()

  return {
    start,
    stop,
    setScroll(v) {
      scroll = Math.min(1, Math.max(0, v))
      if (reducedMotion) frame()
    },
    dispose() {
      stop()
      window.removeEventListener('resize', resize)
      window.removeEventListener('pointermove', onPointer)
      scene.traverse((o) => {
        o.geometry?.dispose?.()
        o.material?.dispose?.()
      })
      composer.dispose?.()
      renderer.dispose()
    },
  }
}
