<template>
  <q-page class="ah-office">
    <canvas ref="canvas" class="ah-office-view" tabindex="0" role="img" :aria-label="`The office: ${summary}. The staff list has the same people as text.`" />

    <div class="ah-office-tags" aria-hidden="true">
      <button v-for="p in crew" :key="p.id" :ref="el => keep(p.id, el)" type="button" tabindex="-1" class="ah-tag" :class="[`is-${p.state}`, { 'is-on': picked === p.id, 'is-act': acts[p.id] }]" @click="visit(p.id)">
        <span class="ah-tag-top"><i :style="{ background: STATE[p.state].color }" />{{ p.key || p.role }}</span>
        <span class="ah-tag-doing">{{ acts[p.id] || p.doing }}</span>
      </button>
    </div>

    <div v-if="failed" class="absolute-center text-center q-pa-lg" style="max-width: 420px">
      <div class="text-subtitle1 text-weight-bold">The 3D office can't open in this browser</div>
      <div class="text-body2 text-muted q-mt-xs">It needs WebGL, which is off or not supported here. The staff list still works.</div>
    </div>

    <div class="ah-office-bar">
      <button type="button" class="ah-office-count" :aria-expanded="list" @click="list = !list">
        <template v-for="c in counts" :key="c.state"><i :style="{ background: STATE[c.state].color }" /><span>{{ c.n }} {{ c.label }}</span></template>
        <q-icon :name="list ? 'expand_less' : 'expand_more'" size="16px" />
      </button>
      <q-btn unelevated no-caps dense class="ah-office-btn" label="Whole office" @click="overview" />
      <q-btn unelevated no-caps dense class="ah-office-btn" label="Flow board" @click="board = true" />
    </div>

    <div v-if="list" class="ah-office-list ah-scrollbox">
      <button v-for="p in crew" :key="p.id" type="button" :class="{ 'is-on': picked === p.id }" @click="visit(p.id)">
        <i :style="{ background: STATE[p.state].color }" />
        <span class="col" style="min-width: 0"><b>{{ p.role }}<template v-if="p.key"> · {{ p.key }}</template></b><span class="ellipsis block text-muted">{{ p.doing }}</span></span>
      </button>
      <a v-if="more" href="#/tasks" class="block q-pa-sm text-caption">{{ more }} older {{ more === 1 ? 'task waits' : 'tasks wait' }} on the Work page</a>
    </div>

    <div v-if="hint && !who && !failed && !bout" class="ah-office-hint">{{ touch ? 'Tap the floor to walk. Tap someone to see their work. Drag to look around.' : 'Click the floor or use W A S D to walk. Click someone to see their work. Drag to look around.' }}</div>

    <div v-if="bout" class="ah-ring">
      <div class="ah-ring-bars">
        <div><span>{{ foe?.key || foe?.role || 'Agent' }}</span><b role="meter" aria-label="Their strength" aria-valuemin="0" aria-valuemax="100" :aria-valuenow="bout.foe"><i :style="{ transform: `scaleX(${bout.foe / 100})` }" /></b></div>
        <div class="is-me"><span>You</span><b role="meter" aria-label="Your strength" aria-valuemin="0" aria-valuemax="100" :aria-valuenow="bout.me"><i :style="{ transform: `scaleX(${bout.me / 100})` }" /></b></div>
      </div>
      <div class="ah-ring-say" role="status">{{ ringSays }}</div>
      <div class="ah-ring-keys">
        <template v-if="bout.stage === 'over'">
          <q-btn unelevated no-caps color="primary" label="Fight again" @click="again" />
          <q-btn unelevated no-caps class="ah-office-btn" label="Back to work" @click="office.leaveFight()" />
        </template>
        <template v-else>
          <button type="button" class="ah-ring-key is-punch" :disabled="bout.stage !== 'on'" @pointerdown.prevent="office.punch()">Punch<kbd v-if="!touch">Space</kbd></button>
          <button type="button" class="ah-ring-key" :disabled="bout.stage !== 'on'" @pointerdown.prevent="office.guard(true)" @pointerup="office.guard(false)" @pointerleave="office.guard(false)" @pointercancel="office.guard(false)" @contextmenu.prevent>Hold to block<kbd v-if="!touch">Shift</kbd></button>
          <q-btn flat no-caps label="Stop" @click="office.leaveFight()" />
        </template>
      </div>
    </div>

    <aside v-if="who && !bout" class="ah-office-card" aria-live="polite">
      <div class="row items-start no-wrap">
        <div class="col" style="min-width: 0">
          <div class="text-caption text-muted">{{ who.role }}<template v-if="who.key"> · {{ who.key }}</template></div>
          <div class="text-subtitle1 text-weight-bold" style="line-height: 1.3; overflow-wrap: anywhere">{{ who.title }}</div>
        </div>
        <q-btn flat round dense icon="close" aria-label="Close" @click="picked = ''" />
      </div>
      <div class="ah-office-now" :style="{ '--c': STATE[who.state].color }">
        <b>{{ STATE[who.state].label }}</b>
        <span>{{ who.doing }}</span>
      </div>
      <p v-if="note" class="text-body2 q-mb-none" style="overflow-wrap: anywhere">{{ note }}</p>

      <ol v-if="who.step !== undefined" class="ah-office-steps" aria-label="How far this task is">
        <li v-for="(s, i) in STEPS" :key="s" :class="{ 'is-done': i < who.step, 'is-now': i === who.step }" :aria-current="i === who.step ? 'step' : undefined"><span>{{ s }}</span></li>
      </ol>

      <div v-if="who.recent.length">
        <div class="ah-section-title q-mb-xs">On the laptop</div>
        <ul class="ah-office-log">
          <li v-for="r in [...who.recent].reverse()" :key="r.id" :class="{ 'is-bad': r.bad, 'is-open': !r.done }"><span>{{ r.text }}</span><time>{{ clock(r.at) }}</time></li>
        </ul>
      </div>
      <div v-if="who.model || who.cost" class="text-caption text-muted">{{ [who.model && modelLabel(who.model), who.cost && `$${who.cost.toFixed(2)} so far`].filter(Boolean).join(' · ') }}</div>

      <div v-if="office">
        <div class="ah-section-title q-mb-xs">{{ who.mistakes?.length ? 'Mistakes so far' : 'Discipline' }}</div>
        <ul v-if="who.mistakes?.length" class="ah-office-log q-mb-sm"><li v-for="m in who.mistakes" :key="m"><span>{{ m }}</span></li></ul>
        <div class="row q-gutter-sm">
          <q-btn-dropdown outline no-caps dense color="negative" class="q-px-sm" label="Punish" :disable="!!acts[who.id]">
            <q-list style="min-width: 210px">
              <q-item v-for="p in PUNISH" :key="p.kind" v-close-popup clickable @click="punish(p.kind)"><q-item-section><q-item-label>{{ p.label }}</q-item-label><q-item-label caption>{{ p.about }}</q-item-label></q-item-section></q-item>
            </q-list>
          </q-btn-dropdown>
          <q-btn outline no-caps dense color="negative" class="q-px-md" label="Fight" :disable="!!acts[who.id]" @click="fight(who.id)" />
        </div>
        <div class="text-caption text-muted q-mt-xs">Just for fun. Their real work carries on.</div>
      </div>

      <q-btn v-if="who.approvals" unelevated no-caps color="primary" label="Review the request" @click="go('#/approvals')" />
      <form v-if="canTalk" class="row no-wrap q-gutter-x-sm items-center" @submit.prevent="say">
        <q-input v-model="words" class="col" outlined dense :placeholder="`Message the ${who.role.toLowerCase()}`" :aria-label="`Message the ${who.role.toLowerCase()}`" maxlength="4000" />
        <q-btn unelevated round dense color="primary" icon="arrow_upward" type="submit" aria-label="Send" :loading="sending" :disable="!words.trim()" />
      </form>
      <q-btn v-if="who.chatId" outline no-caps color="primary" label="Open the full chat" @click="go(`#/chat/${who.chatId}`)" />
    </aside>

    <q-dialog v-model="board">
      <q-card style="width: 1260px; max-width: 94vw" class="q-pa-md">
        <div class="row items-center no-wrap q-mb-sm"><div class="col text-h6 text-weight-bold">Flow board</div><q-btn v-close-popup flat round dense icon="close" aria-label="Close" /></div>
        <div class="ah-office-board">
          <section v-for="(s, i) in STEPS" :key="s">
            <h3>{{ s }}</h3>
            <button v-for="c in cards.filter(x => x.step === i)" :key="c.id" type="button" :style="{ '--c': STATE[c.state].color }" @click="board = false; visit(c.id)"><b>{{ c.key || 'Task' }}</b><span>{{ c.title }}</span><em>{{ c.doing }}</em></button>
          </section>
        </div>
      </q-card>
    </q-dialog>
  </q-page>
</template>

<script setup>
import { useQuasar } from 'quasar'
import { computed, onBeforeUnmount, onMounted, reactive, ref, shallowRef, watch } from 'vue'
import { STATE, STEPS, crewOf, seatCrew } from '../office/crew.js'
import { createOffice } from '../office/scene.js'
import { ROLES, api, go, loadHistory, modelLabel, niceTitle, plain, state, taskTitle } from '../store.js'

const $q = useQuasar()
const canvas = ref(null)
const office = shallowRef(null)
const failed = ref(false)
const picked = ref('')
const list = ref(false)
const board = ref(false)
const hint = ref(true)
const words = ref('')
const sending = ref(false)
const acts = reactive({}) // what somebody says while they are punished or in the ring, by crew id
const bout = ref(null)
const PUNISH = [
  { kind: 'paper', label: 'Throw paper at them', about: 'Three balls, good aim' },
  { kind: 'pushups', label: '10 push-ups', about: 'While you watch' },
  { kind: 'corner', label: 'Stand in the corner', about: '20 seconds, with the hat' }
]
const touch = matchMedia('(pointer: coarse)').matches

// quiet specialists leave after a while, so the crew is looked at again even when nothing new came in
const tick = ref(Date.now())
const ticker = setInterval(() => { tick.value = Date.now() }, 5000)
const name = { task: taskTitle, chat: c => niceTitle(c.title || 'Chat') }
const found = computed(() => crewOf(state, Math.max(tick.value, Date.now()), { name, roles: ROLES }))
const crew = computed(() => found.value.crew)
const more = computed(() => found.value.more)
const who = computed(() => crew.value.find(p => p.id === picked.value))
const cards = computed(() => crew.value.filter(p => p.step !== undefined).map(({ id, key, title, step, state: s, doing }) => ({ id, key, title, step, state: s, doing })))
const counts = computed(() => {
  const n = s => crew.value.filter(p => p.state === s).length
  const all = [{ state: 'working', n: n('working'), label: 'working' }, { state: 'asking', n: n('asking'), label: n('asking') === 1 ? 'needs you' : 'need you' }, { state: 'ready', n: n('ready'), label: 'ready' }, { state: 'stuck', n: n('stuck'), label: 'stuck' }]
  return all.filter((c, i) => c.n || !i)
})
const summary = computed(() => counts.value.map(c => `${c.n} ${c.label}`).join(', '))
const note = computed(() => { const s = plain(who.value?.note || ''); return s.length > 320 ? `${s.slice(0, 319)}…` : s })
// a specialist works for a builder and has no chat of its own; the watchers and the planner have theirs
const canTalk = computed(() => who.value?.chatId && !who.value.parent)
const clock = ts => ts ? new Date(ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : ''

const foe = computed(() => crew.value.find(p => p.id === bout.value?.id))
const ringSays = computed(() => {
  const b = bout.value
  if (b.stage === 'go') return 'Walking to the ring'
  if (b.stage === 'over') return b.winner === 'me' ? 'Knockout. You win' : 'Knockout. You lost to your own agent'
  return { windup: 'Block now!', dizzy: "They're dizzy. Hit hard!", guard: "They're covering up. Wait" }[b.foeDoes] || 'Punch!'
})
function punish (kind) {
  const no = office.value.punish(who.value.id, kind)
  if (no) $q.notify({ message: no })
  hint.value = false
}
function fight (id) {
  const no = office.value.fight(id)
  if (no) return $q.notify({ message: no })
  list.value = false
  canvas.value.focus()
}
function again () { office.value.rematch(); canvas.value.focus() }

let seats = new Map()
watch([crew, office], () => {
  if (!office.value) return
  seats = seatCrew(seats, crew.value)
  office.value.sync(crew.value, seats, cards.value.map(({ doing, id, ...c }) => c))
})
watch(() => $q.dark.isActive, on => office.value?.setDark(on))
watch([who, bout], ([w, b]) => { if (b) return office.value?.setShift(0, canvas.value.clientHeight * 0.1); const wide = $q.screen.gt.sm; office.value?.setShift(w && wide ? 180 : 0, w && !wide ? canvas.value.clientHeight * 0.24 : 0); if (!w && picked.value) picked.value = '' })
watch(picked, () => { words.value = '' })

// the steps a working chat took before this page was open
const asked = new Set()
watch(() => state.chats.filter(c => c.status === 'running' || c.status === 'waiting').map(c => c.id).join(), ids => {
  for (const id of ids.split(',').filter(Boolean)) if (!asked.has(id)) { asked.add(id); loadHistory(id).catch(() => asked.delete(id)) }
}, { immediate: true })

// labels follow their person; the scene places them each frame, past Vue
const tags = new Map()
const keep = (id, el) => el ? tags.set(id, el) : tags.delete(id)
function place (id, x, y, on, far) {
  const el = tags.get(id)
  if (!el) return
  el.style.transform = `translate(${x.toFixed(1)}px, ${y.toFixed(1)}px) translate(-50%, -100%)`
  el.style.visibility = on && !(id === picked.value && far < 7 && !acts[id]) && !(bout.value && bout.value.id !== id) ? 'visible' : 'hidden' // the panel names them; the laptop stays in view
  el.style.zIndex = String(1000 - Math.round(far * 10))
  el.classList.toggle('is-far', far > ($q.screen.lt.md ? 15 : 27))
}

function visit (id) {
  picked.value = id
  if ($q.screen.lt.md) list.value = false
  office.value?.visit(id)
}
function overview () { picked.value = ''; office.value?.overview() }

async function say () {
  const p = who.value
  const text = words.value.trim()
  if (!p || !text || sending.value) return
  sending.value = true
  try {
    await api(`/api/chats/${p.chatId}/messages`, { method: 'POST', body: { text } })
    words.value = ''
    $q.notify({ type: 'positive', message: `Sent to the ${p.role.toLowerCase()}` })
  } catch (e) { $q.notify({ type: 'negative', message: e.message }) } finally { sending.value = false }
}

onMounted(() => {
  try {
    office.value = createOffice(canvas.value, {
      dark: $q.dark.isActive,
      calm: matchMedia('(prefers-reduced-motion: reduce)').matches,
      place,
      onSelect: id => id ? visit(id) : (picked.value = ''),
      onAct: (id, text) => { if (text) acts[id] = text; else delete acts[id] },
      onFight: b => { bout.value = b },
      onBoard: () => { board.value = true },
      onWalk: () => { hint.value = false }
    })
    if (location.search.includes('officetest')) window.office = office.value
  } catch (e) {
    console.error('office:', e)
    failed.value = true
    list.value = true
  }
})
onBeforeUnmount(() => { clearInterval(ticker); office.value?.dispose() })
</script>

<style>
.ah-office { position: relative; overflow: hidden; }
.ah-office-view { position: absolute; inset: 0; width: 100%; height: 100%; display: block; touch-action: none; outline: none; }
.ah-office-view:focus-visible { box-shadow: inset 0 0 0 2px var(--ah-link); }
.ah-office-tags { position: absolute; inset: 0; overflow: hidden; pointer-events: none; z-index: 1; }
.ah-tag { position: absolute; left: 0; top: 0; max-width: 190px; padding: 4px 9px; border: 0; border-radius: 9px; background: var(--ah-card); color: var(--ah-ink); box-shadow: var(--ah-float); font: inherit; font-size: 12px; line-height: 1.3; text-align: left; cursor: pointer; pointer-events: auto; visibility: hidden; will-change: transform; }
.ah-tag-top { display: flex; align-items: center; gap: 6px; font-weight: 600; white-space: nowrap; }
.ah-office i:not(.q-icon) { width: 8px; height: 8px; border-radius: 50%; flex: none; display: inline-block; }
.ah-tag-doing { display: block; color: var(--ah-muted); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.ah-tag.is-resting .ah-tag-doing, .ah-tag.is-ready .ah-tag-doing, .ah-tag.is-queued .ah-tag-doing, .ah-tag.is-far .ah-tag-doing { display: none; }
.ah-tag.is-asking { background: #e08a00; color: #1d1300; }
.ah-tag.is-asking i { background: #1d1300 !important; }
.ah-tag.is-asking .ah-tag-doing { color: #1d1300; }
.ah-tag.is-act .ah-tag-doing { display: block !important; color: inherit; }
.ah-tag.is-on { outline: 2px solid var(--ah-link); }
.ah-office-bar { position: absolute; left: 16px; top: 12px; right: 16px; display: flex; flex-wrap: wrap; gap: 8px; pointer-events: none; z-index: 2; }
.ah-office-bar > * { pointer-events: auto; }
.ah-office-count, .ah-office-btn.q-btn { background: var(--ah-card); color: var(--ah-ink); box-shadow: var(--ah-float); border: 0; border-radius: 10px; min-height: 36px; padding: 0 12px; font: inherit; font-size: 13px; font-weight: 600; }
.ah-office-count { display: inline-flex; align-items: center; gap: 7px; cursor: pointer; font-variant-numeric: tabular-nums; }
.ah-office-count span + i { margin-left: 6px; }
.ah-office-list { position: absolute; left: 16px; top: 56px; width: 290px; max-width: calc(100% - 32px); max-height: min(60%, 460px); background: var(--ah-card); border-radius: 14px; box-shadow: var(--ah-float); padding: 6px; z-index: 3; }
.ah-office-list button { display: flex; align-items: center; gap: 10px; width: 100%; padding: 8px 10px; border: 0; border-radius: 9px; background: none; color: inherit; font: inherit; font-size: 13px; line-height: 1.35; text-align: left; cursor: pointer; }
.ah-office-list button:hover, .ah-office-list button.is-on { background: var(--ah-surface); }
.ah-office button:focus-visible { outline: 2px solid var(--ah-link); outline-offset: 1px; }
.ah-office-hint { position: absolute; left: 50%; bottom: 20px; transform: translateX(-50%); width: max-content; max-width: calc(100% - 32px); padding: 9px 14px; border-radius: 10px; background: rgba(22, 24, 28, 0.84); color: #fff; font-size: 13px; text-align: center; pointer-events: none; z-index: 2; }
.ah-office-card { position: absolute; right: 16px; top: 12px; width: 344px; max-height: calc(100% - 28px); overflow-y: auto; overscroll-behavior: contain; display: flex; flex-direction: column; gap: 14px; padding: 16px; background: var(--ah-card); border-radius: 16px; box-shadow: var(--ah-float); z-index: 4; }
.ah-office-now { display: grid; gap: 1px; padding: 10px 12px; border-radius: 10px; background: color-mix(in srgb, var(--c) 14%, var(--ah-card)); font-size: 14px; overflow-wrap: anywhere; }
.ah-office-steps { list-style: none; margin: 0; padding: 0; display: grid; grid-template-columns: repeat(8, 1fr); gap: 3px; }
.ah-office-steps li { position: relative; height: 6px; border-radius: 3px; background: var(--ah-border); margin-bottom: 20px; }
.ah-office-steps li.is-done { background: #2f9e5b; }
.ah-office-steps li.is-now { background: var(--q-primary); }
.ah-office-steps span { position: absolute; top: 10px; left: 0; font-size: 12px; white-space: nowrap; display: none; }
.ah-office-steps .is-now span { display: block; font-weight: 600; }
.ah-office-steps li:nth-child(n+6) span { left: auto; right: 0; }
.ah-office-log { list-style: none; margin: 0; padding: 0; font-size: 13px; }
.ah-office-log li { display: flex; gap: 10px; padding: 5px 0; border-top: 1px solid var(--ah-border); }
.ah-office-log li:first-child { border-top: 0; }
.ah-office-log span { flex: 1; min-width: 0; overflow-wrap: anywhere; }
.ah-office-log time { color: var(--ah-muted); font-variant-numeric: tabular-nums; white-space: nowrap; }
.ah-office-log .is-open span { font-weight: 600; }
.ah-office-log .is-bad span { color: var(--q-negative); }
.ah-office-board { display: grid; grid-template-columns: repeat(8, minmax(136px, 1fr)); gap: 8px; overflow-x: auto; padding-bottom: 6px; }
.ah-office-board section { background: var(--ah-surface); border-radius: 10px; padding: 8px; min-height: 180px; display: flex; flex-direction: column; gap: 6px; }
.ah-office-board h3 { margin: 0 0 2px; font-size: 13px; font-weight: 600; line-height: 1.4; }
.ah-office-board button { display: grid; gap: 2px; padding: 8px; border: 0; border-radius: 8px; background: color-mix(in srgb, var(--c) 13%, var(--ah-card)); color: inherit; font: inherit; font-size: 12px; line-height: 1.35; text-align: left; cursor: pointer; }
.ah-office-board button span { display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; }
.ah-office-board em { font-style: normal; color: var(--ah-muted); }
.ah-ring { position: absolute; left: 50%; bottom: 16px; transform: translateX(-50%); width: min(560px, calc(100% - 24px)); padding: 14px 16px; border-radius: 16px; background: var(--ah-card); box-shadow: var(--ah-float); z-index: 5; display: grid; gap: 10px; }
.ah-ring-bars { display: grid; grid-template-columns: 1fr 1fr; gap: 16px; font-size: 13px; font-weight: 600; }
.ah-ring-bars .is-me { text-align: right; }
.ah-ring-bars b { display: block; height: 12px; margin-top: 4px; border-radius: 6px; overflow: hidden; background: var(--ah-border); }
.ah-office .ah-ring-bars i { display: block; width: 100%; height: 100%; border-radius: 0; background: #d0312d; transform-origin: left; transition: transform 0.18s ease-out; }
.ah-office .ah-ring-bars .is-me i { background: #2f9e5b; transform-origin: right; }
.ah-ring-say { text-align: center; font-size: 18px; font-weight: 700; line-height: 1.3; }
.ah-ring-keys { display: flex; justify-content: center; gap: 8px; }
.ah-ring-key { flex: 1; min-height: 48px; border: 0; border-radius: 10px; background: var(--ah-surface); color: inherit; font: inherit; font-weight: 600; cursor: pointer; touch-action: none; user-select: none; -webkit-user-select: none; }
.ah-ring-key.is-punch { background: #c8202f; color: #fff; }
.ah-ring-key:active { transform: translateY(1px); }
.ah-ring-key:disabled { opacity: 0.5; cursor: default; }
.ah-ring-key kbd { margin-left: 8px; font: inherit; font-size: 12px; font-weight: 400; opacity: 0.8; }
@media (max-width: 1023px) {
  .ah-office-card { left: 8px; right: 8px; top: auto; bottom: 8px; width: auto; max-height: 52%; }
  .ah-office-bar { left: 8px; right: 8px; }
  .ah-office-count { font-size: 12px; gap: 5px; padding: 0 10px; white-space: nowrap; }
  .ah-office-count span + i { margin-left: 3px; }
}
</style>
