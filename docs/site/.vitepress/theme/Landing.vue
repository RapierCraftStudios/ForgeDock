<script>
// Module scope: the preloader runs once per page life. SPA navigation back to "/" skips it.
let preloaderShown = false
</script>

<script setup>
import { ref, onMounted, onBeforeUnmount, nextTick } from 'vue'

const REPO = 'https://github.com/RapierCraftStudios/ForgeDock'
const STAGES = ['validate', 'plan', 'build', 'review', 'ci', 'merged']

// Titles of real ForgeDock PRs that lanes built and merged (repo history, late Nov 2026).
const POOL = [
  [6361, 'feat(lean): plan and contract in one session'],
  [6363, 'feat(conformance): park futile fix rounds'],
  [6351, 'fix(escalation): route needs-human by cause'],
  [6350, 'feat(dedupe): detect sibling issues before contract freeze'],
  [6348, 'feat(placement): route host-only lanes at placement'],
  [6345, 'fix(contract): newer design decisions bind the contract'],
  [6342, 'fix(escalation): normalise failure signatures by class'],
  [6359, 'perf(lean): overlap the precheck lead'],
  [6330, 'fix(ceiling): legacy model ids keep the 200k window'],
  [6364, 'fix(lightlane): index-scan comment strip'],
  [6352, 'feat(orchestrate): one owner tracker per repo'],
  [6340, 'fix(contract): 0 tests collected is contract.invalid'],
]

const steps = [
  ['Validate', 'Is the issue real and still open work? Invalid or already-fixed issues are closed with evidence. No code.'],
  ['Plan', 'The builder proposes requirements. The engine freezes them as a contract before a line is written.'],
  ['Build', 'One builder session in an isolated worktree, checking itself with your repo’s own commands.'],
  ['Review', 'A separate reviewer checks the diff against the contract and hunts regressions. Fix rounds run fresh and narrow.'],
  ['Merge', 'Required checks, base sync, merge. Deferred items become tracked follow-up issues, never silent gaps.'],
]

const caught = [
  [4465, 'HIGH', 'Merge-conflict resolution silently dropped a lane’s edits to files named like 404-page.tsx, then skipped tests and re-review.'],
  [4468, 'HIGH', 'The acceptance probe could run a command quoted inside a bot-authored issue on the operator’s host.'],
  [4501, 'HIGH', 'Issues reopened after a merge (say, by a failed production probe) were skipped forever.'],
  [4470, 'MED', 'The open-findings release gate passed when every GitHub read failed.'],
  [4516, 'MED', 'A dependency-parser fix turned prose like “see #99” into blocking edges.'],
]

const pillars = [
  ['Durable by construction', 'Every lane records its state on the issue and in a crash-safe run log. Kill it, reboot, lose the session: it resumes from what GitHub says. Two lanes never own the same issue.'],
  ['GitHub is the memory', 'Findings, decisions and trajectories land as structured FORGE comments that later lanes read. Nothing lives only in a chat window.'],
  ['Fails loudly, with a type', 'A lane that can’t finish ends with ci.red, base.conflict, budget.exceeded or needs-human. Mechanical ones retry themselves; the rest wait for you with evidence attached.'],
  ['Humans keep the keys', 'Product direction, spend, credentials, customer-facing actions and releases are always escalated. Never decided by an agent.'],
]

const manifesto =
  'Agents are fast. Fast is not the same as finished. ForgeDock makes every change accountable: a contract frozen before the code, a reviewer that isn’t the builder, CI that has to pass, and a paper trail on GitHub you can audit line by line.'
const manifestoWords = manifesto.split(' ')

// ---- live lanes terminal -------------------------------------------------------------------
const lanes = ref([])
const merged = ref(0)
let next = 0
let laneTimer = null
function freshLane(i, stage = 0) {
  const [num, title] = POOL[next++ % POOL.length]
  return { id: `${num}-${next}-${i}`, num, title, stage, round: 0 }
}
function laneTick() {
  const i = Math.floor(Math.random() * lanes.value.length)
  const lane = lanes.value[i]
  if (lane.stage >= STAGES.length - 1) {
    lanes.value[i] = freshLane(i)
    return
  }
  if (STAGES[lane.stage] === 'review' && lane.round === 0 && Math.random() < 0.35) {
    lane.round = 1
    return
  }
  lane.stage++
  if (lane.stage === STAGES.length - 1) merged.value++
}
lanes.value = [0, 1, 2, 3, 4].map((i) => freshLane(i, [4, 2, 3, 1, 0][i]))

// ---- copy ------------------------------------------------------------------------------------
const copied = ref(false)
async function copy() {
  try {
    await navigator.clipboard.writeText('npx forgedock demo')
    copied.value = true
    setTimeout(() => (copied.value = false), 1600)
  } catch {
    /* clipboard unavailable: the command stays selectable */
  }
}

// ---- preloader + scene + scroll --------------------------------------------------------------
const root = ref(null)
const canvas = ref(null)
const loading = ref(true)
const pct = ref(0)
const webgl = ref(true)
let cleanup = []
let alive = true

function canWebGL() {
  try {
    const c = document.createElement('canvas')
    return !!(c.getContext('webgl2') || c.getContext('webgl'))
  } catch {
    return false
  }
}

onMounted(async () => {
  const reduce = window.matchMedia('(prefers-reduced-motion: reduce)').matches
  const showLoader = !preloaderShown && !reduce
  preloaderShown = true
  if (!showLoader) loading.value = false

  const [{ gsap }, { ScrollTrigger }, LenisMod] = await Promise.all([
    import('gsap'),
    import('gsap/ScrollTrigger'),
    import('lenis'),
  ])
  if (!alive) return
  gsap.registerPlugin(ScrollTrigger)

  // Progress: fonts, hero media, scene module + first frame. Smoothed counter, min ~1.1s.
  const tasks = []
  let done = 0
  const track = (p) => {
    tasks.push(p)
    p.finally(() => done++)
    return p
  }
  track(document.fonts?.ready ?? Promise.resolve())
  track(
    new Promise((res) => {
      const img = new Image()
      img.onload = img.onerror = res
      img.src = '/media/sparks.jpg'
    }),
  )
  let scene = null
  const scenePromise = track(
    (async () => {
      if (!canWebGL()) {
        webgl.value = false
        return
      }
      const { createForgeScene } = await import('./forgeScene.js')
      await nextTick()
      if (!alive) return
      try {
        scene = createForgeScene(canvas.value, { reducedMotion: reduce })
      } catch {
        webgl.value = false
      }
    })(),
  )

  if (showLoader) {
    const t0 = performance.now()
    await new Promise((resolve) => {
      let finished = false
      const finish = () => {
        if (finished) return
        finished = true
        pct.value = 100
        resolve()
      }
      // Hard cap: a slow GPU or a starved frame loop never holds the page past ~4s.
      setTimeout(finish, 4000)
      const tick = () => {
        if (finished) return
        const elapsed = performance.now() - t0
        const loaded = elapsed > 3000 ? 100 : (done / tasks.length) * 100
        const v = Math.min(loaded, (elapsed / 1100) * 100)
        pct.value = Math.max(pct.value, Math.round(v))
        if (v >= 100 || !alive) finish()
        else requestAnimationFrame(tick)
      }
      tick()
    })
    await Promise.race([scenePromise, new Promise((r) => setTimeout(r, 1500))])
    if (!alive) return
    await gsap
      .timeline()
      .to('.pl-word span', { yPercent: -110, stagger: 0.03, duration: 0.5, ease: 'power3.in' })
      .to('.pl-count', { opacity: 0, duration: 0.3 }, '<')
      .to('.preloader', { clipPath: 'inset(0 0 100% 0)', duration: 0.9, ease: 'expo.inOut' }, '-=0.1')
    loading.value = false
  }
  await scenePromise
  if (!alive) {
    scene?.dispose()
    return
  }
  cleanup.push(() => scene?.dispose())

  // Smooth scroll, wired to ScrollTrigger.
  if (!reduce) {
    const lenis = new LenisMod.default({ lerp: 0.1, smoothWheel: true })
    lenis.on('scroll', ScrollTrigger.update)
    const raf = (time) => lenis.raf(time * 1000)
    gsap.ticker.add(raf)
    gsap.ticker.lagSmoothing(0)
    cleanup.push(() => {
      gsap.ticker.remove(raf)
      lenis.destroy()
    })
  }

  const ctx = gsap.context(() => {
    gsap.from('.h-line > span', { yPercent: 115, duration: 1.2, stagger: 0.09, ease: 'expo.out' })
    gsap.from('.hero .reveal', { y: 24, opacity: 0, duration: 1, stagger: 0.08, delay: 0.35, ease: 'power3.out' })

    if (reduce) return

    ScrollTrigger.create({
      trigger: '.hero',
      start: 'top top',
      end: 'bottom top',
      onUpdate: (st) => scene?.setScroll(st.progress),
      onToggle: (st) => (st.isActive ? scene?.start() : scene?.stop()),
    })
    gsap.to('.hero-copy', { yPercent: -30, opacity: 0, ease: 'none', scrollTrigger: { trigger: '.hero', start: 'top top', end: 'bottom top', scrub: true } })

    gsap.to('.mq-a', { xPercent: -30, ease: 'none', scrollTrigger: { trigger: '.marquee', start: 'top bottom', end: 'bottom top', scrub: 0.5 } })
    gsap.fromTo('.mq-b', { xPercent: -30 }, { xPercent: 0, ease: 'none', scrollTrigger: { trigger: '.marquee', start: 'top bottom', end: 'bottom top', scrub: 0.5 } })

    gsap.to('.mf-word', {
      opacity: 1,
      color: '#ffffff',
      stagger: 0.05,
      ease: 'none',
      scrollTrigger: { trigger: '.manifesto', start: 'top 75%', end: 'bottom 45%', scrub: true },
    })

    const mm = gsap.matchMedia()
    mm.add('(min-width: 960px)', () => {
      const n = steps.length
      const tl = gsap.timeline({
        scrollTrigger: { trigger: '.lane-pin', start: 'top top', end: `+=${n * 70}%`, pin: true, scrub: 0.6 },
      })
      tl.fromTo('.lp-media', { clipPath: 'inset(16% 20% 16% 46% round 28px)' }, { clipPath: 'inset(0% 0% 0% 0% round 0px)', ease: 'none', duration: 1 })
      tl.to('.lp-bar i', { scaleX: 1, ease: 'none', duration: n }, 0)
      for (let i = 1; i < n; i++) {
        tl.to(`.lp-step:nth-child(${i})`, { opacity: 0, y: -40, duration: 0.4 }, i)
        tl.fromTo(`.lp-step:nth-child(${i + 1})`, { opacity: 0, y: 40 }, { opacity: 1, y: 0, duration: 0.4 }, i + 0.15)
        tl.to('.lp-num-track', { yPercent: (-100 / n) * i, duration: 0.5, ease: 'power2.inOut' }, i)
      }
    })
    mm.add('(max-width: 959px)', () => {
      gsap.utils.toArray('.lp-step').forEach((el) =>
        gsap.from(el, { opacity: 0, y: 30, duration: 0.8, scrollTrigger: { trigger: el, start: 'top 85%' } }),
      )
    })

    gsap.utils.toArray('[data-parallax]').forEach((el) => {
      gsap.fromTo(el, { yPercent: -10, scale: 1.2 }, { yPercent: 10, scale: 1.05, ease: 'none', scrollTrigger: { trigger: el.closest('section'), start: 'top bottom', end: 'bottom top', scrub: true } })
    })

    gsap.utils.toArray('.rv').forEach((el) =>
      gsap.from(el, { y: 50, opacity: 0, duration: 1, ease: 'power3.out', scrollTrigger: { trigger: el, start: 'top 88%' } }),
    )
    gsap.utils.toArray('.rv-stagger').forEach((el) =>
      gsap.from(el.children, { y: 40, opacity: 0, duration: 0.9, stagger: 0.1, ease: 'power3.out', scrollTrigger: { trigger: el, start: 'top 85%' } }),
    )

    gsap.fromTo('.split-media', { clipPath: 'inset(0 50% 0 50%)' }, { clipPath: 'inset(0 0% 0 0%)', ease: 'power2.out', scrollTrigger: { trigger: '.split', start: 'top 85%', end: 'top 15%', scrub: true } })

    gsap.utils.toArray('.count').forEach((el) => {
      const to = Number(el.dataset.to)
      const o = { v: 0 }
      gsap.to(o, {
        v: to,
        duration: 2,
        ease: 'power3.out',
        scrollTrigger: { trigger: el, start: 'top 90%' },
        onUpdate: () => (el.textContent = Math.round(o.v).toLocaleString('en-US')),
      })
    })
    gsap.from('.stat-rule', { scaleX: 0, transformOrigin: 'left', duration: 1.4, ease: 'expo.out', stagger: 0.12, scrollTrigger: { trigger: '.stats', start: 'top 85%' } })

    gsap.fromTo('.final h2', { scale: 0.82, opacity: 0.2 }, { scale: 1, opacity: 1, ease: 'none', scrollTrigger: { trigger: '.final', start: 'top bottom', end: 'center center', scrub: true } })
  }, root.value)
  cleanup.push(() => ctx.revert())

  // Videos load lazily and play only while visible.
  const io = new IntersectionObserver(
    (entries) =>
      entries.forEach((e) => {
        const v = e.target
        if (e.isIntersecting) {
          if (!v.getAttribute('src')) v.src = v.dataset.src
          if (!reduce) v.play().catch(() => {})
        } else v.pause()
      }),
    { rootMargin: '300px' },
  )
  root.value.querySelectorAll('video[data-src]').forEach((v) => io.observe(v))
  cleanup.push(() => io.disconnect())

  if (!reduce) {
    laneTimer = setInterval(laneTick, 1100)
    scene?.start()
  }
  requestAnimationFrame(() => ScrollTrigger.refresh())
})

onBeforeUnmount(() => {
  alive = false
  clearInterval(laneTimer)
  cleanup.forEach((f) => f())
  cleanup = []
})
</script>

<template>
  <div ref="root" class="fd">
    <!-- PRELOADER -->
    <div v-if="loading" class="preloader" aria-hidden="true">
      <div class="pl-word"><span v-for="(c, i) in 'FORGEDOCK'" :key="i" :style="{ animationDelay: `${i * 0.04}s` }">{{ c }}</span></div>
      <div class="pl-count">{{ String(pct).padStart(3, '0') }}</div>
      <div class="pl-bar"><i :style="{ transform: `scaleX(${pct / 100})` }"></i></div>
    </div>

    <!-- HERO -->
    <section class="hero">
      <canvas v-show="webgl" ref="canvas" class="hero-canvas" aria-hidden="true"></canvas>
      <div v-if="!webgl" class="hero-fallback" aria-hidden="true"></div>
      <div class="hero-vignette" aria-hidden="true"></div>
      <div class="wrap hero-copy">
        <a class="eyebrow reveal" :href="`${REPO}/releases`"><span class="dot"></span> Open source · AGPL-3.0 · built with itself</a>
        <h1>
          <span class="h-line"><span>File issues.</span></span>
          <span class="h-line"><span class="hot">Ship merged PRs.</span></span>
        </h1>
        <p class="lede reveal">
          ForgeDock is the delivery engine for Claude Code. Every issue becomes a lane that validates, plans, builds,
          reviews, passes CI and merges, with every step written to GitHub.
        </p>
        <div class="cta reveal">
          <button class="cmd" @click="copy" aria-label="Copy npx forgedock demo">
            <span class="prompt">$</span> npx forgedock demo <span class="copy">{{ copied ? 'copied' : 'copy' }}</span>
          </button>
          <a class="btn primary" href="/getting-started">Get started <span aria-hidden="true">→</span></a>
          <a class="btn ghost" :href="REPO">★ GitHub</a>
        </div>
      </div>
      <div class="scroll-cue" aria-hidden="true"><span></span>scroll</div>
    </section>

    <!-- MARQUEE -->
    <section class="marquee" aria-hidden="true">
      <div class="mq mq-a">
        <span v-for="n in 3" :key="n">validate <i>✦</i> plan <i>✦</i> build <i>✦</i> review <i>✦</i> ci <i>✦</i> merge <i>✦</i></span>
      </div>
      <div class="mq mq-b outline">
        <span v-for="n in 3" :key="n">ci.red <i>✦</i> base.conflict <i>✦</i> needs-human <i>✦</i> contract.invalid <i>✦</i> merged <i>✦</i></span>
      </div>
    </section>

    <!-- MANIFESTO -->
    <section class="manifesto wrap">
      <p class="kicker">Why ForgeDock</p>
      <p class="mf"><template v-for="(w, i) in manifestoWords" :key="i"><span class="mf-word">{{ w }}</span>{{ ' ' }}</template></p>
    </section>

    <!-- PINNED LANE -->
    <section class="lane-pin">
      <div class="lp-media">
        <video data-src="/media/sparks.mp4" poster="/media/sparks.jpg" muted loop playsinline preload="none"></video>
        <div class="lp-shade"></div>
      </div>
      <div class="wrap lp-inner">
        <div class="lp-left">
          <p class="kicker">The lane</p>
          <h2>The engine decides the next step.<br /><span class="dim">Not the model.</span></h2>
          <div class="lp-num" aria-hidden="true">
            <div class="lp-num-track"><span v-for="i in steps.length" :key="i">0{{ i }}</span></div>
          </div>
          <div class="lp-bar" aria-hidden="true"><i></i></div>
        </div>
        <ol class="lp-steps">
          <li v-for="([t, d], i) in steps" :key="t" class="lp-step">
            <span class="lp-tag">Step 0{{ i + 1 }} / 05</span>
            <h3>{{ t }}</h3>
            <p>{{ d }}</p>
          </li>
        </ol>
      </div>
    </section>

    <!-- PARALLEL -->
    <section class="parallel">
      <div class="px-media"><img data-parallax src="/media/tower.jpg" alt="" loading="lazy" /></div>
      <div class="px-shade"></div>
      <div class="wrap px-inner">
        <div class="rv">
          <p class="kicker">Parallel</p>
          <h2>Many lanes.<br />One register.</h2>
          <p class="body">
            <code>forgedock orchestrate</code> reads the <code>Depends on #N</code> lines, keeps K lanes busy, holds
            admissions when an account hits its limit and recovers CI red, conflicts and engine errors on its own. Lanes
            are detached processes; a daemon re-adopts them after a restart.
          </p>
        </div>
        <div class="term rv" role="img" aria-label="Animated illustration: five lanes advancing issues through validate, plan, build, review, CI and merge">
          <div class="term-bar">
            <span class="lights"><i></i><i></i><i></i></span>
            <span class="term-title">forgedock orchestrate --parallel 5</span>
            <span class="term-meta">merged {{ merged }}</span>
          </div>
          <div class="lanes">
            <div v-for="l in lanes" :key="l.id" class="lane" :class="{ done: l.stage === STAGES.length - 1 }">
              <div class="lane-id"><b>#{{ l.num }}</b><span class="lane-title">{{ l.title }}</span></div>
              <div class="track">
                <span
                  v-for="(s, i) in STAGES"
                  :key="s"
                  class="cell"
                  :class="{ past: i < l.stage, now: i === l.stage, last: i === STAGES.length - 1, fix: i === l.stage && s === 'review' && l.round }"
                ></span>
              </div>
            </div>
          </div>
          <div class="term-foot">
            <span><i class="k ok"></i>done</span><span><i class="k now"></i>running</span><span><i class="k fix"></i>review → fix round</span>
          </div>
        </div>
      </div>
    </section>

    <!-- STATS -->
    <section class="stats-sec wrap">
      <p class="kicker rv">Receipts</p>
      <h2 class="rv">ForgeDock is built with ForgeDock.</h2>
      <p class="body rv">Every number is this repository’s public history. Recount it with <code>gh</code>.</p>
      <div class="stats">
        <div><i class="stat-rule"></i><b class="count" data-to="735">735</b><span>PRs merged in November 2026</span></div>
        <div><i class="stat-rule"></i><b class="count" data-to="2893">2,893</b><span>PRs merged in total</span></div>
        <div><i class="stat-rule"></i><b class="count" data-to="151">151</b><span>releases shipped</span></div>
        <div><i class="stat-rule"></i><b>2h 19m</b><span>median issue → merged (Oct 2026)</span></div>
      </div>
    </section>

    <!-- CHECKED: split video -->
    <section class="split">
      <div class="split-media">
        <video data-src="/media/press.mp4" poster="/media/press.jpg" muted loop playsinline preload="none"></video>
      </div>
      <div class="wrap split-inner">
        <div class="rv">
          <p class="kicker">Checked, not trusted</p>
          <h2>What review stopped before it shipped.</h2>
          <p class="body">
            Every change is held to its frozen contract, a reviewer that isn’t the builder, CI, and a staging panel that
            must post a gate marker before main. These are real catches from two October releases. Open any of them: the
            whole run is on GitHub.
          </p>
        </div>
        <ul class="caught rv-stagger">
          <li v-for="[n, sev, d] in caught" :key="n">
            <a :href="`${REPO}/issues/${n}`"><span class="sev" :class="sev.toLowerCase()">{{ sev }}</span><b>#{{ n }}</b><span>{{ d }}</span></a>
          </li>
        </ul>
      </div>
    </section>

    <!-- PILLARS -->
    <section class="pillars-sec wrap">
      <p class="kicker rv">Built to hold up</p>
      <h2 class="rv">For hundreds of issues, not one demo.</h2>
      <div class="pillars rv-stagger">
        <article v-for="([t, d], i) in pillars" :key="t">
          <span class="pk">0{{ i + 1 }}</span>
          <h3>{{ t }}</h3>
          <p>{{ d }}</p>
        </article>
      </div>
    </section>

    <!-- INSTALL -->
    <section class="install wrap">
      <div class="rv">
        <p class="kicker">Thirty seconds</p>
        <h2>Point it at a repo.</h2>
        <p class="body">
          <code>npx forgedock demo</code> makes a throwaway repo and runs the full pipeline end to end. Inside Claude Code
          it’s <code>/work-on 42</code> and <code>/orchestrate</code>. Runs on your own Claude account; resells no compute.
        </p>
        <div class="cta">
          <a class="btn primary" href="/install">Install options <span aria-hidden="true">→</span></a>
          <a class="btn ghost" href="/docs">Read the docs</a>
        </div>
      </div>
      <div class="code rv">
        <div class="term-bar"><span class="lights"><i></i><i></i><i></i></span><span class="term-title">~/your-repo</span></div>
<pre><span class="c"># the CLI and the durable engine</span>
<span class="prompt">$</span> npm install -g forgedock

<span class="c"># checks env, installs commands, writes forge.yaml</span>
<span class="prompt">$</span> forgedock

<span class="c"># one issue, start to merge</span>
<span class="prompt">$</span> forgedock run-issue 42

<span class="c"># a batch, scheduled from its Depends-on lines</span>
<span class="prompt">$</span> forgedock orchestrate 41 42 43 --parallel 3</pre>
      </div>
    </section>

    <!-- FINAL -->
    <section class="final">
      <video class="final-video" data-src="/media/furnace.mp4" poster="/media/furnace.jpg" muted loop playsinline preload="none"></video>
      <div class="final-shade"></div>
      <div class="wrap final-inner">
        <h2>Stop babysitting<br /><span class="hot">agent sessions.</span></h2>
        <p class="body">Humans decide product, spend, credentials and releases. ForgeDock does the rest, in public, with receipts.</p>
        <div class="cta center">
          <button class="cmd" @click="copy"><span class="prompt">$</span> npx forgedock demo <span class="copy">{{ copied ? 'copied' : 'copy' }}</span></button>
          <a class="btn ghost" href="/for-companies">For companies</a>
        </div>
        <p class="fine">
          AGPL-3.0 core · <a :href="`${REPO}/blob/main/COMMERCIAL-LICENSE.md`">commercial license</a> · unrelated to ForgeRock ·
          footage and photo via <a href="https://www.pexels.com/">Pexels</a>
        </p>
      </div>
    </section>
  </div>
</template>

<style scoped>
.fd {
  --ink: #07080c;
  --ink-2: #0c0e14;
  --line: rgba(255, 255, 255, 0.08);
  --line-2: rgba(255, 255, 255, 0.14);
  --text: #f1f2f5;
  --mute: #9aa3b2;
  --dim: #5f6878;
  --ember: #ff6a1a;
  --ember-2: #ffb020;
  --ok: #3ddc97;
  --fix: #c084fc;
  --display: 'Bricolage Grotesque', 'Inter', system-ui, sans-serif;
  --mono: 'JetBrains Mono', ui-monospace, Menlo, monospace;
  background: var(--ink);
  color: var(--text);
  overflow-x: clip;
}
.wrap { max-width: 1240px; margin: 0 auto; padding: 0 32px; }
a { color: inherit; text-decoration: none; }
code {
  font-family: var(--mono);
  font-size: 0.86em;
  background: rgba(255, 255, 255, 0.06);
  border: 1px solid var(--line);
  padding: 1px 6px;
  border-radius: 6px;
  color: #ffd2b3;
}
.kicker {
  font-family: var(--mono);
  font-size: 12px;
  text-transform: uppercase;
  letter-spacing: 0.16em;
  color: var(--ember);
  margin: 0 0 18px;
}
h2 {
  font-family: var(--display);
  font-size: clamp(38px, 5.4vw, 76px);
  line-height: 0.98;
  letter-spacing: -0.035em;
  font-weight: 800;
  margin: 0 0 22px;
  border: 0;
  padding: 0;
}
h3 { font-family: var(--display); letter-spacing: -0.015em; font-weight: 700; margin: 0 0 12px; }
.dim { color: #4d5361; }
.hot {
  background: linear-gradient(92deg, var(--ember) 5%, var(--ember-2) 95%);
  -webkit-background-clip: text;
  background-clip: text;
  color: transparent;
}
.body { color: #b7bec9; font-size: 18px; line-height: 1.65; max-width: 560px; }

/* PRELOADER */
.preloader {
  position: fixed;
  inset: 0;
  z-index: 200;
  background: #050608;
  display: grid;
  place-items: center;
  clip-path: inset(0 0 0 0);
}
.pl-word {
  display: flex;
  overflow: hidden;
  font-family: var(--display);
  font-weight: 800;
  font-size: clamp(44px, 11vw, 160px);
  letter-spacing: -0.05em;
  line-height: 1;
  padding: 0.08em 0;
}
.pl-word span {
  display: inline-block;
  background: linear-gradient(180deg, #fff 30%, var(--ember-2) 70%, var(--ember));
  -webkit-background-clip: text;
  background-clip: text;
  color: transparent;
  animation: plIn 0.9s cubic-bezier(0.16, 1, 0.3, 1) both;
}
@keyframes plIn { from { transform: translateY(110%); } }
.pl-count {
  position: absolute;
  right: 32px;
  bottom: 28px;
  font-family: var(--mono);
  font-size: 14px;
  color: var(--mute);
  font-variant-numeric: tabular-nums;
}
.pl-bar { position: absolute; left: 0; right: 0; bottom: 0; height: 2px; background: rgba(255, 255, 255, 0.06); }
.pl-bar i {
  display: block;
  height: 100%;
  background: linear-gradient(90deg, var(--ember), var(--ember-2));
  transform-origin: left;
  box-shadow: 0 0 18px var(--ember);
}

/* HERO */
.hero {
  position: relative;
  height: 100svh;
  min-height: 640px;
  margin-top: calc(-1 * var(--vp-nav-height, 64px));
  display: flex;
  align-items: flex-end;
  overflow: hidden;
  isolation: isolate;
}
.hero-canvas, .hero-fallback { position: absolute; inset: 0; width: 100%; height: 100%; z-index: -2; }
.hero-fallback {
  background: radial-gradient(circle at 70% 45%, rgba(255, 106, 26, 0.45), transparent 35%),
    radial-gradient(circle at 70% 45%, rgba(255, 176, 32, 0.25), transparent 55%), var(--ink);
}
.hero-vignette {
  position: absolute;
  inset: 0;
  z-index: -1;
  background: linear-gradient(90deg, rgba(7, 8, 12, 0.85) 0%, rgba(7, 8, 12, 0.35) 45%, transparent 70%),
    linear-gradient(0deg, var(--ink) 0%, transparent 30%);
  pointer-events: none;
}
.hero-copy { width: 100%; padding-bottom: 14vh; }
.eyebrow {
  display: inline-flex;
  align-items: center;
  gap: 10px;
  font-size: 13px;
  color: #c4cad4;
  border: 1px solid var(--line-2);
  padding: 7px 14px;
  border-radius: 999px;
  background: rgba(10, 12, 16, 0.5);
  backdrop-filter: blur(8px);
}
.dot { width: 7px; height: 7px; border-radius: 50%; background: var(--ok); box-shadow: 0 0 0 4px rgba(61, 220, 151, 0.18); }
h1 {
  font-family: var(--display);
  font-size: clamp(52px, 9vw, 148px);
  line-height: 0.92;
  letter-spacing: -0.055em;
  font-weight: 800;
  margin: 28px 0 26px;
}
.h-line { display: block; overflow: hidden; padding-bottom: 0.06em; }
.h-line > span { display: inline-block; }
.lede { font-size: clamp(17px, 1.5vw, 20px); line-height: 1.6; color: #c9ced7; max-width: 560px; }
.cta { display: flex; flex-wrap: wrap; gap: 12px; margin-top: 34px; }
.cta.center { justify-content: center; }
.cmd {
  font-family: var(--mono);
  font-size: 15px;
  display: inline-flex;
  align-items: center;
  gap: 10px;
  padding: 0 8px 0 18px;
  height: 52px;
  border-radius: 14px;
  background: rgba(14, 16, 22, 0.75);
  backdrop-filter: blur(10px);
  border: 1px solid var(--line-2);
  color: var(--text);
  cursor: pointer;
  transition: border-color 0.25s, transform 0.25s;
}
.cmd:hover { border-color: var(--ember); transform: translateY(-2px); }
.prompt { color: var(--ember); }
.copy {
  font-size: 11px;
  text-transform: uppercase;
  letter-spacing: 0.08em;
  color: var(--mute);
  background: rgba(255, 255, 255, 0.07);
  padding: 7px 10px;
  border-radius: 9px;
  min-width: 60px;
  text-align: center;
}
.btn {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  height: 52px;
  padding: 0 24px;
  border-radius: 14px;
  font-weight: 600;
  font-size: 15px;
  transition: transform 0.25s, box-shadow 0.25s, background 0.25s;
}
.btn.primary {
  background: linear-gradient(135deg, var(--ember), #ff8a1f);
  color: #1a0b02;
  box-shadow: 0 12px 40px -10px rgba(255, 106, 26, 0.8);
}
.btn.primary:hover { transform: translateY(-2px); box-shadow: 0 18px 50px -10px rgba(255, 106, 26, 1); }
.btn.ghost { border: 1px solid var(--line-2); background: rgba(14, 16, 22, 0.5); backdrop-filter: blur(10px); }
.btn.ghost:hover { background: rgba(255, 255, 255, 0.07); }
.scroll-cue {
  position: absolute;
  right: 32px;
  bottom: 32px;
  display: flex;
  align-items: center;
  gap: 12px;
  font-family: var(--mono);
  font-size: 11px;
  letter-spacing: 0.2em;
  text-transform: uppercase;
  color: var(--mute);
}
.scroll-cue span {
  width: 1px;
  height: 44px;
  background: linear-gradient(var(--ember), transparent);
  animation: cue 1.8s ease-in-out infinite;
  transform-origin: top;
}
@keyframes cue {
  0% { transform: scaleY(0); }
  50% { transform: scaleY(1); }
  100% { transform: scaleY(1); opacity: 0; }
}

/* MARQUEE */
.marquee { padding: 56px 0; overflow: hidden; border-block: 1px solid var(--line); background: var(--ink-2); }
.mq {
  display: flex;
  white-space: nowrap;
  font-family: var(--display);
  font-weight: 800;
  font-size: clamp(48px, 8vw, 120px);
  letter-spacing: -0.04em;
  line-height: 1.05;
}
.mq span { padding-right: 0.4em; }
.mq i { font-style: normal; color: var(--ember); font-size: 0.5em; vertical-align: middle; margin: 0 0.25em; }
.mq.outline {
  color: transparent;
  -webkit-text-stroke: 1px rgba(255, 255, 255, 0.28);
  font-family: var(--mono);
  font-weight: 600;
  font-size: clamp(34px, 5.5vw, 84px);
  letter-spacing: -0.03em;
}
.mq.outline i { -webkit-text-stroke: 0; }

/* MANIFESTO */
.manifesto { padding-top: 160px; padding-bottom: 160px; }
.mf {
  font-family: var(--display);
  font-weight: 700;
  font-size: clamp(30px, 4.2vw, 60px);
  line-height: 1.12;
  letter-spacing: -0.03em;
  max-width: 1100px;
  margin: 0;
}
.mf-word { opacity: 0.16; color: #9aa3b2; }

/* PINNED LANE */
.lane-pin { position: relative; height: 100vh; min-height: 680px; overflow: hidden; isolation: isolate; }
.lp-media { position: absolute; inset: 0; z-index: -1; clip-path: inset(16% 20% 16% 46% round 28px); }
.lp-media video { width: 100%; height: 100%; object-fit: cover; }
.lp-shade {
  position: absolute;
  inset: 0;
  background: linear-gradient(90deg, rgba(7, 8, 12, 0.92) 0%, rgba(7, 8, 12, 0.55) 55%, rgba(7, 8, 12, 0.7) 100%);
}
.lp-inner { height: 100%; display: grid; grid-template-columns: 1.1fr 1fr; gap: 64px; align-items: center; }
.lp-num { height: clamp(120px, 16vw, 220px); overflow: hidden; margin-top: 24px; }
.lp-num-track span {
  display: block;
  height: clamp(120px, 16vw, 220px);
  font-family: var(--display);
  font-weight: 800;
  font-size: clamp(120px, 16vw, 220px);
  line-height: 1;
  letter-spacing: -0.06em;
  color: transparent;
  -webkit-text-stroke: 2px rgba(255, 138, 61, 0.7);
}
.lp-bar { margin-top: 28px; height: 2px; max-width: 420px; background: rgba(255, 255, 255, 0.1); }
.lp-bar i {
  display: block;
  height: 100%;
  background: linear-gradient(90deg, var(--ember), var(--ember-2));
  transform: scaleX(0);
  transform-origin: left;
  box-shadow: 0 0 14px var(--ember);
}
.lp-steps { list-style: none; margin: 0; padding: 0; position: relative; min-height: 280px; }
.lp-step {
  position: absolute;
  inset: 0 0 auto 0;
  opacity: 0;
  padding: 36px;
  border-radius: 24px;
  border: 1px solid var(--line-2);
  background: rgba(10, 12, 16, 0.62);
  backdrop-filter: blur(14px);
}
.lp-step:first-child { opacity: 1; }
.lp-tag { font-family: var(--mono); font-size: 12px; color: var(--ember-2); letter-spacing: 0.1em; text-transform: uppercase; }
.lp-step h3 { font-size: clamp(34px, 3.6vw, 52px); margin: 14px 0; }
.lp-step p { color: #c4cad4; font-size: 18px; line-height: 1.6; margin: 0; }

/* PARALLEL */
.parallel { position: relative; padding: 180px 0; overflow: hidden; isolation: isolate; }
.px-media { position: absolute; inset: 0; z-index: -2; overflow: hidden; }
.px-media img { width: 100%; height: 100%; object-fit: cover; filter: saturate(0.9) contrast(1.05); }
.px-shade {
  position: absolute;
  inset: 0;
  z-index: -1;
  background: linear-gradient(180deg, var(--ink) 0%, rgba(7, 8, 12, 0.55) 25%, rgba(7, 8, 12, 0.7) 75%, var(--ink) 100%),
    linear-gradient(90deg, rgba(7, 8, 12, 0.9), rgba(7, 8, 12, 0.3));
}
.px-inner { display: grid; grid-template-columns: 1fr 1.1fr; gap: 56px; align-items: center; }
.term, .code {
  background: rgba(12, 14, 19, 0.82);
  backdrop-filter: blur(16px);
  border: 1px solid var(--line-2);
  border-radius: 18px;
  box-shadow: 0 50px 100px -30px rgba(0, 0, 0, 0.9), 0 0 90px -30px rgba(255, 106, 26, 0.35);
  overflow: hidden;
  font-family: var(--mono);
}
.term-bar {
  display: flex;
  align-items: center;
  gap: 14px;
  padding: 13px 16px;
  border-bottom: 1px solid var(--line);
  font-size: 12px;
  color: var(--mute);
}
.lights { display: inline-flex; gap: 6px; }
.lights i { width: 10px; height: 10px; border-radius: 50%; background: #ff5f57; }
.lights i:nth-child(2) { background: #febc2e; }
.lights i:nth-child(3) { background: #28c840; }
.term-title { color: #d5d9e0; }
.term-meta { margin-left: auto; color: var(--ok); font-variant-numeric: tabular-nums; }
.lane {
  display: grid;
  grid-template-columns: minmax(0, 1fr) auto;
  gap: 14px;
  align-items: center;
  padding: 0 16px;
  height: 52px;
  border-top: 1px solid var(--line);
  transition: background 0.4s;
}
.lanes .lane:first-child { border-top: 0; }
.lane.done { background: rgba(61, 220, 151, 0.06); }
.lane-id { display: flex; gap: 10px; min-width: 0; font-size: 12.5px; }
.lane-id b { color: var(--ember-2); font-weight: 600; }
.lane-title { color: #c4cad4; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.track { display: grid; grid-template-columns: repeat(6, 30px); gap: 5px; }
.cell {
  height: 8px;
  border-radius: 4px;
  background: rgba(255, 255, 255, 0.07);
  transition: background 0.35s, box-shadow 0.35s, height 0.35s;
  align-self: center;
}
.cell.past { background: rgba(61, 220, 151, 0.6); }
.cell.now {
  height: 16px;
  background: linear-gradient(90deg, var(--ember), var(--ember-2));
  box-shadow: 0 0 16px rgba(255, 106, 26, 0.7);
  animation: pulse 1.1s ease-in-out infinite;
}
.cell.now.fix { background: var(--fix); box-shadow: 0 0 16px rgba(192, 132, 252, 0.7); }
.cell.now.last { background: var(--ok); box-shadow: 0 0 16px rgba(61, 220, 151, 0.7); animation: none; }
@keyframes pulse { 50% { opacity: 0.6; } }
.term-foot {
  display: flex;
  flex-wrap: wrap;
  gap: 18px;
  padding: 12px 16px;
  border-top: 1px solid var(--line);
  font-size: 11px;
  color: var(--dim);
}
.k { display: inline-block; width: 9px; height: 9px; border-radius: 3px; margin-right: 6px; }
.k.ok { background: rgba(61, 220, 151, 0.6); }
.k.now { background: var(--ember); }
.k.fix { background: var(--fix); }

/* STATS */
.stats-sec { padding-top: 160px; padding-bottom: 140px; }
.stats { margin-top: 64px; display: grid; grid-template-columns: repeat(4, 1fr); gap: 32px; }
.stat-rule { display: block; height: 1px; background: linear-gradient(90deg, var(--ember), transparent); margin-bottom: 26px; }
.stats b {
  display: block;
  font-family: var(--display);
  font-size: clamp(48px, 6vw, 92px);
  letter-spacing: -0.05em;
  font-weight: 800;
  line-height: 0.95;
  font-variant-numeric: tabular-nums;
}
.stats span { display: block; margin-top: 14px; color: var(--mute); font-size: 15px; }

/* SPLIT */
.split { position: relative; padding: 150px 0; isolation: isolate; overflow: hidden; }
.split-media { position: absolute; inset: 0; z-index: -1; }
.split-media video { width: 100%; height: 100%; object-fit: cover; }
.split-media::after {
  content: '';
  position: absolute;
  inset: 0;
  background: linear-gradient(90deg, rgba(7, 8, 12, 0.92) 0%, rgba(7, 8, 12, 0.55) 55%, rgba(7, 8, 12, 0.7) 100%),
    linear-gradient(180deg, var(--ink), transparent 20%, transparent 80%, var(--ink));
}
.split-inner { display: grid; grid-template-columns: 1fr 1fr; gap: 64px; align-items: center; }
.caught { list-style: none; padding: 0; margin: 0; display: grid; gap: 10px; }
.caught a {
  display: grid;
  grid-template-columns: auto auto 1fr;
  gap: 12px;
  align-items: baseline;
  padding: 18px 20px;
  border-radius: 16px;
  border: 1px solid var(--line-2);
  background: rgba(12, 14, 19, 0.7);
  backdrop-filter: blur(12px);
  font-size: 14.5px;
  line-height: 1.55;
  color: #c4cad4;
  transition: border-color 0.25s, transform 0.25s;
}
.caught a:hover { border-color: rgba(255, 106, 26, 0.6); transform: translateX(6px); }
.caught b { font-family: var(--mono); color: var(--text); }
.sev { font-family: var(--mono); font-size: 10px; letter-spacing: 0.08em; padding: 3px 7px; border-radius: 6px; align-self: center; }
.sev.high { background: rgba(255, 77, 77, 0.16); color: #ff8a8a; }
.sev.med { background: rgba(255, 176, 32, 0.16); color: var(--ember-2); }

/* PILLARS */
.pillars-sec { padding-top: 110px; padding-bottom: 100px; }
.pillars { margin-top: 56px; display: grid; grid-template-columns: repeat(2, 1fr); gap: 18px; }
.pillars article {
  position: relative;
  padding: 38px;
  border-radius: 22px;
  border: 1px solid var(--line);
  background: linear-gradient(180deg, rgba(255, 255, 255, 0.035), rgba(255, 255, 255, 0.01));
  overflow: hidden;
  transition: border-color 0.3s, transform 0.3s;
}
.pillars article::before {
  content: '';
  position: absolute;
  inset: -1px;
  background: radial-gradient(400px circle at 0% 0%, rgba(255, 106, 26, 0.18), transparent 60%);
  opacity: 0;
  transition: opacity 0.4s;
}
.pillars article:hover { border-color: rgba(255, 106, 26, 0.45); transform: translateY(-4px); }
.pillars article:hover::before { opacity: 1; }
.pk { font-family: var(--mono); font-size: 12px; color: var(--ember); }
.pillars h3 { font-size: 28px; margin-top: 18px; position: relative; }
.pillars p { color: var(--mute); font-size: 16px; line-height: 1.65; margin: 0; position: relative; }

/* INSTALL */
.install {
  padding-top: 120px;
  padding-bottom: 160px;
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 64px;
  align-items: center;
}
.code pre { margin: 0; padding: 24px 24px 28px; font-size: 14px; line-height: 1.8; color: #e6e9ee; overflow-x: auto; }
.code .c { color: var(--dim); }

/* FINAL */
.final { position: relative; min-height: 100vh; display: grid; place-items: center; text-align: center; overflow: hidden; isolation: isolate; }
.final-video { position: absolute; inset: 0; width: 100%; height: 100%; object-fit: cover; z-index: -2; }
.final-shade {
  position: absolute;
  inset: 0;
  z-index: -1;
  background: radial-gradient(ellipse at center, rgba(7, 8, 12, 0.45), rgba(7, 8, 12, 0.92) 70%),
    linear-gradient(180deg, var(--ink), transparent 25%, transparent 75%, var(--ink));
}
.final-inner { padding-top: 120px; padding-bottom: 120px; }
.final h2 { font-size: clamp(48px, 8.5vw, 140px); line-height: 0.92; letter-spacing: -0.055em; }
.final .body { margin-inline: auto; }
.fine { margin-top: 26px; font-size: 13px; color: var(--dim); }
.fine a { text-decoration: underline; text-underline-offset: 3px; }

/* RESPONSIVE */
@media (max-width: 959px) {
  .lane-pin { height: auto; padding: 120px 0; }
  .lp-media { clip-path: none; }
  .lp-inner, .px-inner, .split-inner, .install { grid-template-columns: 1fr; gap: 40px; }
  .lp-num, .lp-bar { display: none; }
  .lp-steps { min-height: 0; display: grid; gap: 14px; }
  .lp-step { position: relative; opacity: 1; padding: 26px; }
  .stats { grid-template-columns: repeat(2, 1fr); }
}
@media (max-width: 640px) {
  .wrap { padding: 0 16px; }
  .hero-copy { padding-bottom: 12vh; }
  .hero-vignette { background: linear-gradient(0deg, var(--ink) 5%, rgba(7, 8, 12, 0.7) 45%, transparent 75%); }
  .scroll-cue { display: none; }
  .manifesto, .stats-sec, .pillars-sec { padding-top: 100px; padding-bottom: 90px; }
  .parallel, .split { padding: 110px 0; }
  .pillars { grid-template-columns: 1fr; }
  .pillars article { padding: 26px; }
  .cmd { width: 100%; justify-content: space-between; }
  .btn { flex: 1; justify-content: center; }
  .lane-title { display: none; }
  .track { grid-template-columns: repeat(6, 22px); }
  .caught a { grid-template-columns: auto 1fr; }
  .caught a > span:last-child { grid-column: 1 / -1; }
  .stats { gap: 24px; }
}
@media (prefers-reduced-motion: reduce) {
  .mf-word { opacity: 1; color: inherit; }
  .lp-media { clip-path: none; }
  .scroll-cue span, .cell.now { animation: none; }
}
</style>
