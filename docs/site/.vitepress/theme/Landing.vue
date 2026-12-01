<script setup>
import { ref, onMounted, onBeforeUnmount } from 'vue'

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

const lanes = ref([])
const merged = ref(0)
const elapsed = ref('00:00')
const copied = ref('')
let next = 0
let timer = null
let clock = null
let t0 = 0

function freshLane(i, stage = 0) {
  const [num, title] = POOL[next++ % POOL.length]
  return { id: `${num}-${Date.now()}-${i}`, num, title, stage, round: 0, flash: false }
}

function tick() {
  const i = Math.floor(Math.random() * lanes.value.length)
  const lane = lanes.value[i]
  if (lane.stage >= STAGES.length - 1) {
    lanes.value[i] = freshLane(i)
    return
  }
  // Review sometimes finds something: a narrow fix round, then review again.
  if (STAGES[lane.stage] === 'review' && lane.round === 0 && Math.random() < 0.35) {
    lane.round = 1
    lane.flash = true
    setTimeout(() => (lane.flash = false), 900)
    return
  }
  lane.stage++
  if (lane.stage === STAGES.length - 1) merged.value++
}

async function copy(text) {
  try {
    await navigator.clipboard.writeText(text)
    copied.value = text
    setTimeout(() => (copied.value = ''), 1600)
  } catch {
    /* clipboard unavailable: the command stays selectable */
  }
}

onMounted(() => {
  lanes.value = [0, 1, 2, 3, 4].map((i) => freshLane(i, [4, 2, 3, 1, 0][i]))
  const reduce = window.matchMedia('(prefers-reduced-motion: reduce)').matches
  if (reduce) return
  t0 = Date.now()
  timer = setInterval(tick, 1100)
  clock = setInterval(() => {
    const s = Math.floor((Date.now() - t0) / 1000)
    elapsed.value = `${String(Math.floor(s / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`
  }, 1000)
})
onBeforeUnmount(() => {
  clearInterval(timer)
  clearInterval(clock)
})

const pillars = [
  {
    k: '01',
    t: 'One lane per issue. Many in parallel.',
    d: 'orchestrate reads the Depends on #N lines, keeps K lanes busy, and recovers CI red, merge conflicts and engine errors itself. It asks you only about product, spend, credentials and releases.',
  },
  {
    k: '02',
    t: 'Durable by construction.',
    d: 'Every lane records its state on the issue and in a crash-safe run log. Kill it, reboot, lose the session: it resumes from what GitHub says. Two lanes never own the same issue.',
  },
  {
    k: '03',
    t: 'Checked, not trusted.',
    d: 'Each change is held to a contract frozen before a line is written. A separate reviewer blocks unimplemented requirements and regressions, CI must pass, and a staging panel posts a gate marker before anything reaches main.',
  },
  {
    k: '04',
    t: 'GitHub is the memory.',
    d: 'Findings, decisions and trajectories land as structured FORGE comments that later lanes read. Nothing lives only in a chat window, and you can audit every step.',
  },
]

const steps = [
  ['Validate', 'Is the issue real and still open work? Invalid or already-fixed issues are closed with evidence, no code.'],
  ['Plan', 'The builder proposes requirements. The engine freezes them as a contract.'],
  ['Build', 'One builder session in an isolated worktree, checking itself with your repo’s own commands.'],
  ['Review', 'A separate reviewer checks the diff against the contract. Fix rounds run fresh and narrow.'],
  ['Merge', 'Required checks, base sync, merge. Deferred items become tracked follow-up issues, never silent gaps.'],
]

const caught = [
  [4465, 'HIGH', 'Merge-conflict resolution silently dropped a lane’s edits to files named like 404-page.tsx, then skipped tests and re-review.'],
  [4468, 'HIGH', 'The acceptance probe could run a command quoted inside a bot-authored issue on the operator’s host.'],
  [4501, 'HIGH', 'Issues reopened after a merge (say, by a failed production probe) were skipped forever.'],
  [4470, 'MED', 'The open-findings release gate passed when every GitHub read failed.'],
  [4516, 'MED', 'A dependency-parser fix turned prose like “see #99” into blocking edges.'],
]

const outcomes = ['ci.red', 'base.conflict', 'budget.exceeded', 'contract.invalid', 'needs-human', 'merged']
</script>

<template>
  <div class="fd">
    <!-- HERO -->
    <section class="hero">
      <div class="glow" aria-hidden="true"></div>
      <div class="grid" aria-hidden="true"></div>
      <div class="wrap hero-inner">
        <div class="hero-copy">
          <a class="eyebrow" :href="`${REPO}/releases`">
            <span class="dot"></span> Open source · AGPL-3.0 · built with itself
          </a>
          <h1>
            File issues.<br />
            <span class="hot">Ship merged PRs.</span>
          </h1>
          <p class="lede">
            ForgeDock is the delivery engine for Claude Code. Every issue becomes a lane that validates, plans,
            builds, reviews, passes CI and merges, with each step written to GitHub so nothing is lost and
            everything can be audited.
          </p>
          <div class="cta">
            <button class="cmd" @click="copy('npx forgedock demo')" aria-label="Copy npx forgedock demo">
              <span class="prompt">$</span> npx forgedock demo
              <span class="copy">{{ copied === 'npx forgedock demo' ? 'copied' : 'copy' }}</span>
            </button>
            <a class="btn primary" href="/getting-started">Get started →</a>
            <a class="btn ghost" :href="REPO">GitHub</a>
          </div>
          <p class="fine">Runs on your own Claude Code account. Resells no compute. Needs <code>gh</code> and Node 18+.</p>
        </div>

        <div class="term" role="img" aria-label="Animated illustration: five lanes advancing issues through validate, plan, build, review, CI and merge">
          <div class="term-bar">
            <span class="lights"><i></i><i></i><i></i></span>
            <span class="term-title">forgedock orchestrate --parallel 5</span>
            <span class="term-meta">{{ elapsed }} · merged {{ merged }}</span>
          </div>
          <div class="term-head">
            <span>lane</span>
            <span v-for="s in STAGES" :key="s" class="col">{{ s }}</span>
          </div>
          <TransitionGroup name="lane" tag="div" class="lanes">
            <div v-for="l in lanes" :key="l.id" class="lane" :class="{ done: l.stage === STAGES.length - 1, flash: l.flash }">
              <div class="lane-id">
                <b>#{{ l.num }}</b>
                <span class="lane-title">{{ l.title }}</span>
              </div>
              <div class="track">
                <span
                  v-for="(s, i) in STAGES"
                  :key="s"
                  class="cell"
                  :class="{ past: i < l.stage, now: i === l.stage, last: i === STAGES.length - 1, fix: i === l.stage && s === 'review' && l.round }"
                >
                  <template v-if="i === l.stage && s === 'review' && l.round">↺</template>
                </span>
              </div>
            </div>
          </TransitionGroup>
          <div class="term-foot">
            <span><i class="k ok"></i> step done</span>
            <span><i class="k now"></i> running</span>
            <span><i class="k fix"></i> review found something → fix round</span>
          </div>
        </div>
      </div>
    </section>

    <!-- PROOF -->
    <section class="proof">
      <div class="wrap">
        <p class="proof-k">ForgeDock is built with ForgeDock. Every number is public history you can recount.</p>
        <div class="stats">
          <div><b>735</b><span>PRs merged in November 2026</span></div>
          <div><b>2,893</b><span>PRs merged in this repo</span></div>
          <div><b>151</b><span>releases shipped</span></div>
          <div><b>2h 19m</b><span>median issue → merged<br /><small>(Oct 2026, 475 issues)</small></span></div>
        </div>
        <pre class="recount"><span class="prompt">$</span> gh api -X GET search/issues -f q="repo:RapierCraftStudios/ForgeDock is:pr is:merged merged:2026-11-01..2026-11-30" --jq .total_count</pre>
      </div>
    </section>

    <!-- PIPELINE -->
    <section class="sec">
      <div class="wrap">
        <p class="kicker">The lane</p>
        <h2>The engine decides the next step. Not the model.</h2>
        <ol class="steps">
          <li v-for="([t, d], i) in steps" :key="t">
            <span class="n">{{ String(i + 1).padStart(2, '0') }}</span>
            <h3>{{ t }}</h3>
            <p>{{ d }}</p>
          </li>
        </ol>
      </div>
    </section>

    <!-- PILLARS -->
    <section class="sec alt">
      <div class="wrap">
        <p class="kicker">Why it holds up</p>
        <h2>Built for running hundreds of issues, not one demo.</h2>
        <div class="pillars">
          <article v-for="p in pillars" :key="p.k">
            <span class="pk">{{ p.k }}</span>
            <h3>{{ p.t }}</h3>
            <p>{{ p.d }}</p>
          </article>
        </div>
      </div>
    </section>

    <!-- CAUGHT -->
    <section class="sec">
      <div class="wrap two">
        <div>
          <p class="kicker">The gates work</p>
          <h2>What review stopped before it shipped.</h2>
          <p class="body">
            Two releases in October. Each defect was found by a reviewer, filed, fixed by a lane and re-verified.
            Click any of them: the whole run is on GitHub.
          </p>
          <div class="outcomes">
            <p class="body small">And when a lane can’t finish, it says exactly why:</p>
            <span v-for="o in outcomes" :key="o" class="chip" :class="{ good: o === 'merged' }">{{ o }}</span>
          </div>
        </div>
        <ul class="caught">
          <li v-for="[n, sev, d] in caught" :key="n">
            <a :href="`${REPO}/issues/${n}`">
              <span class="sev" :class="sev.toLowerCase()">{{ sev }}</span>
              <b>#{{ n }}</b>
              <span>{{ d }}</span>
            </a>
          </li>
        </ul>
      </div>
    </section>

    <!-- WATCH -->
    <section class="sec alt">
      <div class="wrap">
        <p class="kicker">Watch it run</p>
        <h2>Lanes flip labels live while you do something else.</h2>
        <div class="gif">
          <img src="/demo.gif" loading="lazy" width="900" height="506" alt="ForgeDock running several GitHub issues in parallel: lanes validate, build, review and merge, flipping workflow labels live" />
        </div>
      </div>
    </section>

    <!-- INSTALL -->
    <section class="sec">
      <div class="wrap two">
        <div>
          <p class="kicker">Thirty seconds</p>
          <h2>Point it at a repo.</h2>
          <p class="body">
            <code>npx forgedock demo</code> makes a throwaway repo and runs the full pipeline end to end. On your own
            repo, <code>forgedock</code> checks your environment, installs the commands and writes a
            <code>forge.yaml</code> for you to review. Inside Claude Code it’s <code>/work-on 42</code> and
            <code>/orchestrate</code>.
          </p>
          <div class="cta">
            <a class="btn primary" href="/install">Install options →</a>
            <a class="btn ghost" href="/docs">Read the docs</a>
          </div>
        </div>
        <div class="code">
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
      </div>
    </section>

    <!-- FINAL -->
    <section class="final">
      <div class="glow small" aria-hidden="true"></div>
      <div class="wrap">
        <h2>Stop babysitting agent sessions.</h2>
        <p class="body">Humans decide product, spend, credentials and releases. ForgeDock does the rest, in public, with receipts.</p>
        <div class="cta center">
          <button class="cmd" @click="copy('npx forgedock demo')">
            <span class="prompt">$</span> npx forgedock demo
            <span class="copy">{{ copied === 'npx forgedock demo' ? 'copied' : 'copy' }}</span>
          </button>
          <a class="btn ghost" href="/for-companies">For companies</a>
        </div>
        <p class="fine">
          AGPL-3.0 core, <a :href="`${REPO}/blob/main/COMMERCIAL-LICENSE.md`">commercial license</a> available.
          Unrelated to ForgeRock.
        </p>
      </div>
    </section>
  </div>
</template>

<style scoped>
.fd {
  --ink: #090b10;
  --ink-2: #0e1118;
  --line: rgba(255, 255, 255, 0.08);
  --line-2: rgba(255, 255, 255, 0.14);
  --text: #eef0f4;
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
.wrap {
  max-width: 1200px;
  margin: 0 auto;
  padding: 0 24px;
}
a {
  color: inherit;
  text-decoration: none;
}
code {
  font-family: var(--mono);
  font-size: 0.88em;
  background: rgba(255, 255, 255, 0.06);
  border: 1px solid var(--line);
  padding: 1px 6px;
  border-radius: 6px;
  color: #ffd2b3;
}

/* HERO */
.hero {
  position: relative;
  padding: 96px 0 88px;
  isolation: isolate;
}
.glow {
  position: absolute;
  inset: -20% -10% auto;
  height: 720px;
  background: radial-gradient(ellipse 50% 45% at 30% 30%, rgba(255, 106, 26, 0.28), transparent 70%),
    radial-gradient(ellipse 40% 40% at 80% 20%, rgba(255, 176, 32, 0.12), transparent 70%);
  filter: blur(10px);
  z-index: -1;
  animation: breathe 9s ease-in-out infinite;
}
.glow.small {
  inset: auto 0 -40%;
  height: 520px;
  background: radial-gradient(ellipse 45% 50% at 50% 60%, rgba(255, 106, 26, 0.22), transparent 70%);
}
@keyframes breathe {
  50% {
    opacity: 0.7;
    transform: scale(1.04);
  }
}
.grid {
  position: absolute;
  inset: 0;
  z-index: -1;
  background-image: linear-gradient(var(--line) 1px, transparent 1px), linear-gradient(90deg, var(--line) 1px, transparent 1px);
  background-size: 56px 56px;
  mask-image: radial-gradient(ellipse 70% 60% at 50% 30%, #000 30%, transparent 80%);
  opacity: 0.5;
}
.hero-inner {
  display: grid;
  grid-template-columns: 1.12fr 1fr;
  gap: 48px;
  align-items: center;
}
.eyebrow {
  display: inline-flex;
  align-items: center;
  gap: 10px;
  font-size: 13px;
  color: var(--mute);
  border: 1px solid var(--line-2);
  padding: 6px 14px;
  border-radius: 999px;
  background: rgba(255, 255, 255, 0.03);
  transition: border-color 0.2s;
}
.eyebrow:hover {
  border-color: rgba(255, 106, 26, 0.6);
}
.dot {
  width: 7px;
  height: 7px;
  border-radius: 50%;
  background: var(--ok);
  box-shadow: 0 0 0 4px rgba(61, 220, 151, 0.18);
}
h1 {
  font-family: var(--display);
  font-size: clamp(42px, 5.6vw, 76px);
  line-height: 0.98;
  letter-spacing: -0.035em;
  font-weight: 800;
  margin: 26px 0 22px;
}
.hot {
  background: linear-gradient(92deg, var(--ember) 10%, var(--ember-2) 90%);
  -webkit-background-clip: text;
  background-clip: text;
  color: transparent;
}
.lede {
  font-size: 19px;
  line-height: 1.6;
  color: #c4cad4;
  max-width: 540px;
}
.cta {
  display: flex;
  flex-wrap: wrap;
  gap: 12px;
  margin-top: 32px;
}
.cta.center {
  justify-content: center;
}
.cmd {
  font-family: var(--mono);
  font-size: 15px;
  display: inline-flex;
  align-items: center;
  gap: 10px;
  padding: 0 8px 0 16px;
  height: 48px;
  border-radius: 12px;
  background: #11141b;
  border: 1px solid var(--line-2);
  color: var(--text);
  cursor: pointer;
  transition: border-color 0.2s, transform 0.2s;
}
.cmd:hover {
  border-color: var(--ember);
  transform: translateY(-1px);
}
.prompt {
  color: var(--ember);
}
.copy {
  font-size: 11px;
  text-transform: uppercase;
  letter-spacing: 0.08em;
  color: var(--mute);
  background: rgba(255, 255, 255, 0.06);
  padding: 6px 9px;
  border-radius: 8px;
  min-width: 58px;
  text-align: center;
}
.btn {
  display: inline-flex;
  align-items: center;
  height: 48px;
  padding: 0 22px;
  border-radius: 12px;
  font-weight: 600;
  font-size: 15px;
  transition: transform 0.2s, box-shadow 0.2s, background 0.2s;
}
.btn.primary {
  background: linear-gradient(135deg, var(--ember), #ff8a1f);
  color: #1a0b02;
  box-shadow: 0 10px 30px -10px rgba(255, 106, 26, 0.7);
}
.btn.primary:hover {
  transform: translateY(-1px);
  box-shadow: 0 14px 36px -10px rgba(255, 106, 26, 0.9);
}
.btn.ghost {
  border: 1px solid var(--line-2);
  color: var(--text);
}
.btn.ghost:hover {
  background: rgba(255, 255, 255, 0.05);
}
.fine {
  margin-top: 18px;
  font-size: 13px;
  color: var(--dim);
}
.fine a {
  text-decoration: underline;
  text-underline-offset: 3px;
}

/* TERMINAL */
.term,
.code {
  background: linear-gradient(180deg, #10131a, #0b0d12);
  border: 1px solid var(--line-2);
  border-radius: 16px;
  box-shadow: 0 40px 80px -30px rgba(0, 0, 0, 0.8), 0 0 0 1px rgba(255, 106, 26, 0.06), 0 0 80px -20px rgba(255, 106, 26, 0.25);
  overflow: hidden;
  font-family: var(--mono);
}
.term-bar {
  display: flex;
  align-items: center;
  gap: 14px;
  padding: 12px 16px;
  border-bottom: 1px solid var(--line);
  font-size: 12px;
  color: var(--mute);
}
.lights {
  display: inline-flex;
  gap: 6px;
}
.lights i {
  width: 10px;
  height: 10px;
  border-radius: 50%;
  background: #2a2f3a;
}
.lights i:first-child {
  background: #ff5f57;
}
.lights i:nth-child(2) {
  background: #febc2e;
}
.lights i:nth-child(3) {
  background: #28c840;
}
.term-title {
  color: #d5d9e0;
}
.term-meta {
  margin-left: auto;
  color: var(--ok);
  font-variant-numeric: tabular-nums;
}
.term-head,
.lane {
  display: grid;
  grid-template-columns: minmax(0, 1fr) 252px;
  gap: 14px;
  align-items: center;
  padding: 0 16px;
}
.term-head {
  font-size: 10px;
  text-transform: uppercase;
  letter-spacing: 0.08em;
  color: var(--dim);
  padding-top: 12px;
  padding-bottom: 6px;
}
.term-head {
  grid-template-columns: minmax(0, 1fr) repeat(6, 38px);
  gap: 14px 5px;
}
.term-head > span:first-child {
  margin-right: 9px;
}
.col {
  text-align: center;
  font-size: 9px;
  overflow: hidden;
}
.lanes {
  position: relative;
  padding-bottom: 6px;
}
.lane {
  height: 50px;
  border-top: 1px solid var(--line);
  transition: background 0.4s;
}
.lane.flash {
  background: rgba(192, 132, 252, 0.08);
}
.lane.done {
  background: rgba(61, 220, 151, 0.05);
}
.lane-id {
  display: flex;
  gap: 10px;
  min-width: 0;
  font-size: 12.5px;
}
.lane-id b {
  color: var(--ember-2);
  font-weight: 600;
}
.lane-title {
  color: #c4cad4;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.track {
  display: grid;
  grid-template-columns: repeat(6, 38px);
  gap: 5px;
}
.cell {
  height: 10px;
  border-radius: 4px;
  background: rgba(255, 255, 255, 0.06);
  display: grid;
  place-items: center;
  font-size: 11px;
  color: #fff;
  transition: background 0.35s, box-shadow 0.35s, height 0.35s;
}
.cell.past {
  background: rgba(61, 220, 151, 0.55);
}
.cell.now {
  height: 18px;
  background: linear-gradient(90deg, var(--ember), var(--ember-2));
  box-shadow: 0 0 16px rgba(255, 106, 26, 0.6);
  animation: pulse 1.1s ease-in-out infinite;
}
.lane.flash .cell.now,
.cell.now.fix {
  background: var(--fix);
  box-shadow: 0 0 16px rgba(192, 132, 252, 0.6);
}
.cell.now.last {
  background: var(--ok);
  box-shadow: 0 0 16px rgba(61, 220, 151, 0.6);
  animation: none;
}
@keyframes pulse {
  50% {
    opacity: 0.65;
  }
}
.term-foot {
  display: flex;
  flex-wrap: wrap;
  gap: 18px;
  padding: 12px 16px;
  border-top: 1px solid var(--line);
  font-size: 11px;
  color: var(--dim);
}
.k {
  display: inline-block;
  width: 10px;
  height: 10px;
  border-radius: 3px;
  margin-right: 6px;
  vertical-align: -1px;
}
.k.ok {
  background: rgba(61, 220, 151, 0.55);
}
.k.now {
  background: var(--ember);
}
.k.fix {
  background: var(--fix);
}
.lane-enter-active,
.lane-leave-active {
  transition: all 0.45s ease;
}
.lane-enter-from {
  opacity: 0;
  transform: translateX(-12px);
}
.lane-leave-active {
  position: absolute;
  width: 100%;
}
.lane-leave-to {
  opacity: 0;
  transform: translateX(12px);
}

/* PROOF */
.proof {
  border-block: 1px solid var(--line);
  background: var(--ink-2);
  padding: 44px 0 40px;
}
.proof-k {
  color: var(--mute);
  font-size: 14px;
  margin: 0 0 22px;
}
.stats {
  display: grid;
  grid-template-columns: repeat(4, 1fr);
  gap: 1px;
  background: var(--line);
  border: 1px solid var(--line);
  border-radius: 14px;
  overflow: hidden;
}
.stats > div {
  background: var(--ink-2);
  padding: 22px 24px;
}
.stats b {
  display: block;
  font-family: var(--display);
  font-size: clamp(32px, 4vw, 46px);
  letter-spacing: -0.03em;
  font-weight: 800;
  line-height: 1;
}
.stats span {
  display: block;
  margin-top: 10px;
  color: var(--mute);
  font-size: 14px;
  line-height: 1.4;
}
.stats small {
  color: var(--dim);
}
.recount {
  margin: 18px 0 0;
  font-family: var(--mono);
  font-size: 12px;
  color: var(--dim);
  white-space: pre-wrap;
  word-break: break-all;
}

/* SECTIONS */
.sec {
  padding: 112px 0;
}
.sec.alt {
  background: var(--ink-2);
  border-block: 1px solid var(--line);
}
.kicker {
  font-family: var(--mono);
  font-size: 12px;
  text-transform: uppercase;
  letter-spacing: 0.14em;
  color: var(--ember);
  margin: 0 0 14px;
}
h2 {
  font-family: var(--display);
  font-size: clamp(32px, 4.2vw, 54px);
  line-height: 1.04;
  letter-spacing: -0.03em;
  font-weight: 800;
  margin: 0 0 18px;
  max-width: 780px;
  border: 0;
  padding: 0;
}
h3 {
  font-family: var(--display);
  font-size: 20px;
  letter-spacing: -0.01em;
  margin: 0 0 10px;
  font-weight: 700;
}
.body {
  color: #b7bec9;
  font-size: 17px;
  line-height: 1.65;
  max-width: 560px;
}
.body.small {
  font-size: 14px;
  color: var(--mute);
}
.two {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 64px;
  align-items: start;
}

/* STEPS */
.steps {
  list-style: none;
  padding: 0;
  margin: 48px 0 0;
  display: grid;
  grid-template-columns: repeat(5, 1fr);
  gap: 0;
  counter-reset: s;
  position: relative;
}
.steps::before {
  content: '';
  position: absolute;
  top: 19px;
  left: 20px;
  right: 20px;
  height: 2px;
  background: linear-gradient(90deg, var(--ember), var(--ember-2), var(--ok));
  opacity: 0.5;
}
.steps li {
  position: relative;
  padding-right: 22px;
}
.steps .n {
  position: relative;
  display: inline-grid;
  place-items: center;
  width: 40px;
  height: 40px;
  border-radius: 12px;
  background: var(--ink);
  border: 1px solid rgba(255, 106, 26, 0.5);
  color: var(--ember-2);
  font-family: var(--mono);
  font-size: 13px;
  margin-bottom: 22px;
}
.steps p {
  color: var(--mute);
  font-size: 15px;
  line-height: 1.6;
  margin: 0;
}

/* PILLARS */
.pillars {
  margin-top: 48px;
  display: grid;
  grid-template-columns: repeat(2, 1fr);
  gap: 18px;
}
.pillars article {
  position: relative;
  padding: 32px;
  border-radius: 18px;
  border: 1px solid var(--line);
  background: linear-gradient(180deg, rgba(255, 255, 255, 0.03), transparent);
  transition: border-color 0.25s, transform 0.25s;
  overflow: hidden;
}
.pillars article::after {
  content: '';
  position: absolute;
  inset: auto -30% -60% auto;
  width: 260px;
  height: 260px;
  background: radial-gradient(circle, rgba(255, 106, 26, 0.16), transparent 70%);
  opacity: 0;
  transition: opacity 0.3s;
}
.pillars article:hover {
  border-color: rgba(255, 106, 26, 0.4);
  transform: translateY(-2px);
}
.pillars article:hover::after {
  opacity: 1;
}
.pk {
  font-family: var(--mono);
  font-size: 12px;
  color: var(--ember);
}
.pillars h3 {
  font-size: 24px;
  margin-top: 14px;
}
.pillars p {
  color: var(--mute);
  font-size: 15.5px;
  line-height: 1.65;
  margin: 0;
}

/* CAUGHT */
.caught {
  list-style: none;
  padding: 0;
  margin: 0;
  display: grid;
  gap: 10px;
}
.caught a {
  display: grid;
  grid-template-columns: auto auto 1fr;
  gap: 12px;
  align-items: baseline;
  padding: 16px 18px;
  border-radius: 14px;
  border: 1px solid var(--line);
  background: rgba(255, 255, 255, 0.02);
  font-size: 14.5px;
  line-height: 1.55;
  color: #c4cad4;
  transition: border-color 0.2s, background 0.2s;
}
.caught a:hover {
  border-color: rgba(255, 106, 26, 0.45);
  background: rgba(255, 106, 26, 0.05);
}
.caught b {
  font-family: var(--mono);
  color: var(--text);
}
.sev {
  font-family: var(--mono);
  font-size: 10px;
  letter-spacing: 0.08em;
  padding: 3px 7px;
  border-radius: 6px;
  align-self: center;
}
.sev.high {
  background: rgba(255, 77, 77, 0.14);
  color: #ff8080;
}
.sev.med {
  background: rgba(255, 176, 32, 0.14);
  color: var(--ember-2);
}
.outcomes {
  margin-top: 28px;
}
.chip {
  display: inline-block;
  font-family: var(--mono);
  font-size: 12.5px;
  padding: 6px 11px;
  margin: 0 8px 8px 0;
  border-radius: 8px;
  border: 1px solid var(--line-2);
  color: #d5d9e0;
}
.chip.good {
  border-color: rgba(61, 220, 151, 0.5);
  color: var(--ok);
}

/* GIF */
.gif {
  margin-top: 40px;
  border-radius: 18px;
  border: 1px solid var(--line-2);
  overflow: hidden;
  box-shadow: 0 40px 80px -30px rgba(0, 0, 0, 0.8);
}
.gif img {
  display: block;
  width: 100%;
  height: auto;
}

/* CODE */
.code pre {
  margin: 0;
  padding: 22px 22px 26px;
  font-size: 14px;
  line-height: 1.75;
  color: #e6e9ee;
  overflow-x: auto;
}
.code .c {
  color: var(--dim);
}

/* FINAL */
.final {
  position: relative;
  isolation: isolate;
  padding: 128px 0 120px;
  text-align: center;
  overflow: hidden;
}
.final .glow {
  z-index: -1;
}
.final h2 {
  margin-inline: auto;
  font-size: clamp(38px, 5.4vw, 72px);
}
.final .body {
  margin-inline: auto;
}

/* RESPONSIVE */
@media (max-width: 1000px) {
  .hero-inner,
  .two {
    grid-template-columns: 1fr;
    gap: 48px;
  }
  .steps {
    grid-template-columns: 1fr;
    gap: 28px;
  }
  .steps::before {
    top: 20px;
    bottom: 20px;
    left: 19px;
    right: auto;
    width: 2px;
    height: auto;
    background: linear-gradient(180deg, var(--ember), var(--ember-2), var(--ok));
  }
  .steps li {
    padding: 0 0 0 64px;
  }
  .steps .n {
    position: absolute;
    left: 0;
    top: 0;
  }
  .stats {
    grid-template-columns: repeat(2, 1fr);
  }
}
@media (max-width: 640px) {
  .wrap {
    padding: 0 16px;
  }
  .hero {
    padding: 56px 0 64px;
  }
  .sec {
    padding: 80px 0;
  }
  .pillars {
    grid-template-columns: 1fr;
  }
  .pillars article {
    padding: 24px;
  }
  .term-head {
    grid-template-columns: minmax(0, 1fr) repeat(6, 22px);
  }
  .lane {
    grid-template-columns: minmax(0, 1fr) 157px;
  }
  .track {
    grid-template-columns: repeat(6, 22px);
  }
  .col {
    font-size: 0;
  }
  .term-meta {
    display: none;
  }
  .lane-title {
    display: none;
  }
  .lane-id {
    font-size: 12px;
  }
  .cmd {
    width: 100%;
    justify-content: space-between;
  }
  .btn {
    flex: 1;
    justify-content: center;
  }
  .caught a {
    grid-template-columns: auto 1fr;
  }
  .caught a > span:last-child {
    grid-column: 1 / -1;
  }
}
@media (prefers-reduced-motion: reduce) {
  .glow,
  .cell.now {
    animation: none;
  }
}
</style>
