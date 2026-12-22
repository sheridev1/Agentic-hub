<template>
  <div v-if="b" class="ah-card ah-today">
    <!-- header -->
    <div class="ah-today-head row items-center no-wrap q-gutter-x-md">
      <div class="ah-icon-chip"><q-icon name="psychology" size="24px" :style="b.enabled ? '' : 'opacity: 0.55'" /></div>
      <div class="col" style="min-width: 0">
        <div class="row items-center q-gutter-x-sm no-wrap">
          <div class="text-subtitle1 text-weight-bold ellipsis">{{ d ? dayLabel : 'One Brain' }}</div>
          <span class="ah-pill" :class="pill.cls"><span class="ah-dot" :class="{ 'is-pulsing': busy }" />{{ pill.label }}</span>
        </div>
        <div class="text-caption text-muted ellipsis">{{ line }}</div>
      </div>
      <q-btn v-if="b.enabled && d && !busy" flat round dense size="sm" icon="refresh" class="ah-ghost" aria-label="Gather and plan again" :loading="saving" @click="startAgain"><q-tooltip>Gather and plan again</q-tooltip></q-btn>
      <q-toggle :model-value="b.enabled" :disable="saving" color="primary" aria-label="Turn the Brain on or off" @update:model-value="toggle" />
    </div>

    <div v-if="!b.enabled" class="ah-today-body text-body2 text-muted">
      One brain plans your day from verified facts. Builders start only when you tap Go, and nothing is posted unless you tap Send.
    </div>

    <div v-else-if="!d" class="ah-today-body row items-center q-gutter-md">
      <div class="col text-body2 text-muted">Your day starts when you open the laptop. You can also start it now.</div>
      <q-btn unelevated rounded no-caps color="primary" icon="wb_sunny" label="Start my day" :loading="saving" @click="startAgain" />
    </div>

    <template v-else>
      <!-- start of day in progress -->
      <div v-if="busy && d.stage !== 'wrapping'" class="ah-today-body">
        <div class="ah-steps row no-wrap">
          <div v-for="s in STEPS" :key="s.key" class="col ah-step" :class="stepState(s.key)">
            <q-spinner v-if="stepState(s.key) === 'is-now'" size="14px" />
            <q-icon v-else :name="stepState(s.key) === 'is-done' ? 'check_circle' : 'radio_button_unchecked'" size="16px" />
            <span>{{ s.label }}</span>
          </div>
        </div>
      </div>

      <div v-if="d.stage === 'failed'" class="ah-today-body">
        <div class="ah-alert is-error row no-wrap items-center q-gutter-x-sm">
          <q-icon name="error_outline" size="18px" />
          <div class="col" style="word-break: break-word">{{ d.error || 'The start of day failed.' }}</div>
          <q-btn flat dense no-caps label="Try again" :loading="saving" @click="startAgain" />
        </div>
      </div>

      <template v-if="d.plan">
        <div class="ah-today-body column no-wrap q-gutter-y-md">
          <div class="ah-summary">{{ d.plan.summary }}</div>

          <div v-if="d.state?.now" class="ah-board">
            <div class="ah-board-cell is-now"><div class="ah-label">Now</div><div>{{ d.state.now }}</div></div>
            <div v-if="d.state.next?.length" class="ah-board-cell"><div class="ah-label">Next</div><div v-for="n in d.state.next" :key="n" class="ah-board-item">{{ n }}</div></div>
            <div v-if="d.state.waiting?.length" class="ah-board-cell"><div class="ah-label">Waiting on</div><div v-for="n in d.state.waiting" :key="n" class="ah-board-item">{{ n }}</div></div>
          </div>

          <div v-if="b.working" class="ah-alert is-info row no-wrap items-center q-gutter-x-sm">
            <q-spinner size="16px" />
            <div class="col ellipsis">{{ b.working.phase === 'checking' ? 'Checker reviewing' : 'Builder working on' }}: {{ b.working.title }}</div>
            <q-btn flat dense no-caps label="Watch" @click="openTask(b.working.taskId)" />
            <q-btn flat dense no-caps color="negative" label="Stop" :loading="saving" @click="stopWorking" />
          </div>
        </div>

        <div v-if="d.plan.top?.length" class="ah-today-section">
          <div class="ah-label q-mb-sm">Top for today</div>
          <div class="column">
            <div v-for="(t, i) in d.plan.top" :key="i" class="ah-top row no-wrap items-start q-gutter-x-md">
              <span class="ah-num">{{ i + 1 }}</span>
              <div class="col" style="min-width: 0">
                <div class="text-body2 text-weight-medium"><span v-if="t.order" class="text-muted">{{ t.order }}. </span>{{ t.title }}</div>
                <div class="text-caption text-muted">{{ t.why }} <fact-links :ids="t.factIds" /></div>
              </div>
              <span v-if="t.estimateMinutes" class="ah-chip">{{ duration(t.estimateMinutes) }}</span>
            </div>
          </div>
        </div>

        <div v-if="d.ready?.length" class="ah-today-section">
          <div class="ah-label q-mb-sm row items-center q-gutter-x-xs"><q-icon name="merge" size="14px" /><span>Ready to merge</span></div>
          <div class="column q-gutter-y-xs">
            <a v-for="r in d.ready" :key="r.pr" :href="r.url" target="_blank" rel="noopener" class="ah-link-row row no-wrap items-start q-gutter-x-sm">
              <q-icon name="check_circle" color="positive" size="18px" style="margin-top: 2px" />
              <div class="col" style="min-width: 0">
                <div class="text-body2 text-weight-medium ellipsis">#{{ r.pr }} {{ prTitle(r.title).text }}</div>
                <div class="text-caption text-muted">{{ r.reason }}</div>
              </div>
              <q-icon name="open_in_new" size="14px" class="text-muted" style="margin-top: 4px" />
            </a>
          </div>
        </div>

        <div v-if="d.checks?.length || b.checking" class="ah-today-section">
          <div class="ah-label q-mb-sm row items-center q-gutter-x-xs"><q-icon name="fact_check" size="14px" /><span>Preview checks</span></div>
          <div class="column q-gutter-y-xs">
            <div v-for="c in [...d.checks].reverse()" :key="c.id" class="row no-wrap items-start q-gutter-x-sm">
              <q-spinner v-if="c.status === 'running'" size="16px" style="margin-top: 3px" />
              <q-icon v-else :name="CHECK[c.status]?.icon" :color="CHECK[c.status]?.color" size="18px" style="margin-top: 2px" />
              <div class="col" style="min-width: 0">
                <div class="text-body2"><span class="text-weight-medium">#{{ c.pr }} {{ c.ticket }}</span> · {{ CHECK[c.status]?.label }}<template v-if="c.criteria?.length"> · {{ c.criteria.filter(x => x.met).length }}/{{ c.criteria.length }} met</template></div>
                <div v-if="c.summary || c.blocked" class="text-caption text-muted ah-clamp2">{{ c.blocked || c.summary }}</div>
              </div>
              <q-btn v-if="c.preview" flat round dense size="sm" icon="public" class="ah-ghost" :href="c.preview" target="_blank"><q-tooltip>Open the preview</q-tooltip></q-btn>
              <q-btn v-if="c.chatId" flat round dense size="sm" icon="forum" class="ah-ghost" @click="go(`#/chat/${c.chatId}`)"><q-tooltip>See what QA did</q-tooltip></q-btn>
            </div>
          </div>
        </div>

        <div v-if="sections.length" class="ah-today-section ah-grid">
          <div v-for="sec in sections" :key="sec.key" class="column q-gutter-y-xs">
            <div class="ah-label row items-center q-gutter-x-xs"><q-icon :name="sec.icon" size="14px" /><span>{{ sec.label }}</span></div>
            <div v-for="(x, i) in d.plan[sec.key]" :key="i" class="text-body2 ah-line">{{ x.text }} <fact-links :ids="x.factIds" /></div>
          </div>
        </div>

        <div v-if="proposed.length" class="ah-today-section">
          <div class="ah-label q-mb-sm">Today's plan: approve to start</div>
          <div class="column">
            <div v-for="t in proposed" :key="t.id" class="ah-task row no-wrap items-start q-gutter-x-sm">
              <q-icon :name="KIND_ICON[t.kind] || 'task_alt'" size="18px" class="text-muted" style="margin-top: 2px" />
              <div class="col" style="min-width: 0">
                <div class="text-body2 text-weight-medium">{{ t.title }}</div>
                <div class="text-caption text-muted ah-clamp2">{{ t.instructions }}</div>
              </div>
              <q-btn flat round dense size="sm" icon="close" class="ah-ghost" aria-label="Drop this task" @click="drop(t)"><q-tooltip>Drop</q-tooltip></q-btn>
            </div>
          </div>
        </div>
      </template>

      <!-- end of day: the notebook tomorrow starts from; Update writes it again from Jira and the task chats as they are now -->
      <div v-if="d.wrapup" class="ah-today-section column q-gutter-y-sm">
        <div class="row items-center no-wrap q-gutter-x-sm">
          <div class="col ah-label">End of day · {{ clock(d.wrapup.at) }}{{ d.wrapup.updates ? ` · updated ${d.wrapup.updates === 1 ? 'once' : `${d.wrapup.updates} times`}` : '' }}</div>
          <q-btn flat dense no-caps size="sm" icon="refresh" :label="updating ? 'Updating…' : 'Update'" :loading="saving === 'wrap'" :disable="updating || busy" @click="updateWrap">
            <q-tooltip max-width="280px">Write it again from Jira and the task chats as they are now, for what you finished or changed since. The PPL end of day is redrafted only if it wasn't posted.</q-tooltip>
          </q-btn>
        </div>
        <div v-if="updating" class="text-caption text-muted row items-center q-gutter-x-xs"><q-spinner size="12px" /><span>The Brain is reading Jira and the task chats again…</span></div>
        <div class="ah-grid">
          <div v-for="g in wrapGroups" :key="g.label" class="column q-gutter-y-xs">
            <div class="text-caption text-weight-medium">{{ g.label }} · {{ g.items.length }}</div>
            <div v-for="(x, i) in g.items" :key="i" class="text-body2 ah-line ah-clamp3" :title="x">{{ x }}</div>
          </div>
        </div>
      </div>

      <!-- footer -->
      <div class="ah-today-foot row items-center q-gutter-sm">
        <q-btn v-if="proposed.length" unelevated rounded no-caps color="primary" icon="play_arrow" :label="`Approve plan · ${proposed.length} item${proposed.length === 1 ? '' : 's'}`" :loading="saving === true" @click="goAll" />
        <q-btn v-if="needs" outline rounded no-caps color="primary" icon="inbox" :label="`Needs you · ${needs}`" @click="go('#/needs')" />
        <q-space />
        <q-btn v-if="d.brainChatId" flat dense no-caps class="ah-ghost" icon="forum" label="Brain chat" @click="go(`#/chat/${d.brainChatId}`)" />
        <q-btn flat dense no-caps class="ah-ghost" icon="groups" label="Team" @click="go('#/team')" />
        <q-btn v-if="d.plan && !busy && d.stage !== 'wrapped'" flat dense no-caps class="ah-ghost" icon="refresh" label="Update plan" :loading="saving === true" @click="startAgain">
          <q-tooltip max-width="280px">Gather again from Jira, Bitbucket, git and the task chats, and plan again. Approved and finished work stays; unsent drafts are redrafted.</q-tooltip>
        </q-btn>
        <q-btn v-if="d.plan && !busy && d.stage !== 'wrapped'" flat dense no-caps class="ah-ghost" icon="bedtime" label="Wrap up" :loading="saving === true" @click="wrapUp" />
      </div>
    </template>
  </div>
</template>

<script setup>
import { useQuasar } from 'quasar'
import { computed, ref } from 'vue'
import { STAGES, ago, api, askReason, go, needsYouCount, now, prTitle, state } from '../store.js'
import FactLinks from './FactLinks.vue'

const $q = useQuasar()
const saving = ref(false)
const b = computed(() => state.brain)
const d = computed(() => b.value?.day)
const needs = computed(needsYouCount)
const busy = computed(() => ['gathering', 'verifying', 'planning', 'wrapping'].includes(d.value?.stage))
const proposed = computed(() => (d.value?.tasks || []).filter(t => ['proposed', 'proposed-later'].includes(t.status)))
const dayLabel = computed(() => new Date(`${d.value.id}T12:00:00`).toLocaleDateString([], { weekday: 'short', day: 'numeric', month: 'short' }))

const STEPS = [{ key: 'gathering', label: 'Gather' }, { key: 'verifying', label: 'Verify' }, { key: 'planning', label: 'Plan' }]
const SECTIONS = [
  { key: 'needsYou', label: 'Needs you', icon: 'front_hand' },
  { key: 'leftovers', label: 'Left over', icon: 'history' },
  { key: 'extras', label: 'Extras', icon: 'lightbulb' },
  { key: 'risks', label: 'Risks', icon: 'warning_amber' }
]
const sections = computed(() => SECTIONS.filter(s => d.value?.plan?.[s.key]?.length))
const KIND_ICON = { 'review-fix': 'rate_review', ticket: 'confirmation_number', investigate: 'search', other: 'task_alt' }
const CHECK = {
  running: { label: 'checking now' },
  passed: { label: 'passed', icon: 'verified', color: 'positive' },
  failed: { label: 'found problems', icon: 'error_outline', color: 'negative' },
  blocked: { label: 'could not check', icon: 'help_outline', color: 'warning' }
}
const ORDER = STEPS.map(s => s.key)
const stepState = k => {
  const now = ORDER.indexOf(d.value.stage)
  const me = ORDER.indexOf(k)
  return me < now ? 'is-done' : me === now ? 'is-now' : ''
}

const pill = computed(() => !b.value.enabled ? { label: 'Off', cls: '' } : d.value ? STAGES[d.value.stage] || { label: d.value.stage, cls: '' } : { label: 'On', cls: 'is-live' })
const line = computed(() => {
  if (!b.value.enabled) return 'Plans your day; you decide what runs and what is sent'
  if (!d.value) return 'Waiting for you to start the day'
  const c = d.value.counts
  const how = { laptop: 'when you opened the laptop', app: 'when you opened Agent Hub', manual: 'by you', start: 'when Agent Hub started', wake: 'when the laptop woke' }[d.value.trigger] || ''
  return [`Started ${ago(d.value.startedAt)} ${how}`.trim(), c.facts && `${c.verified} of ${c.facts} facts verified`].filter(Boolean).join(' · ')
})
const duration = m => m >= 60 ? `${Math.round(m / 30) / 2} h` : `${m} min`

const fail = e => $q.notify({ type: 'negative', message: e.message })
async function call (url, body, key = true) {
  saving.value = key
  try {
    state.brain = await api(url, { method: 'POST', body: body ?? {} })
  } catch (e) {
    fail(e)
  } finally {
    saving.value = false
  }
}
const toggle = enabled => call('/api/brain', { enabled })
const startAgain = () => call('/api/brain/start')
const goAll = () => call('/api/brain/go')
const wrapUp = () => call('/api/brain/wrapup')
const updateWrap = () => call('/api/brain/wrapup/update', {}, 'wrap')
// the end of day as written (and updated): the groups that have something in them
const updating = computed(() => !!d.value?.updatingAt && now.value - d.value.updatingAt < 10 * 60e3)
const wrapGroups = computed(() => {
  const w = d.value?.wrapup || {}
  return [['Done', w.done], ['In progress', w.inProgress], ['Blocked', w.blocked], ['Promises', w.promises], ['Tomorrow', w.tomorrow]]
    .filter(([, items]) => items?.length).map(([label, items]) => ({ label, items }))
})
const clock = ts => ts ? new Date(ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : ''
const drop = t => askReason($q, { title: 'Drop this task?', message: t.title, ok: 'Drop', color: 'negative' },
  reason => call(`/api/brain/tasks/${t.id}/drop`, { reason }))
function stopWorking () {
  const t = d.value.tasks.find(x => x.id === b.value.working?.taskId)
  if (!t) return
  askReason($q, { title: 'Stop this task?', message: `${t.title}\n\nThe builder stops now. Its worktree stays as it is and nothing was pushed.`, ok: 'Stop', color: 'negative' },
    reason => call(`/api/brain/tasks/${t.id}/drop`, { reason }))
}
const openTask = id => {
  const t = d.value.tasks.find(x => x.id === id)
  go(t?.chatId ? `#/chat/${t.chatId}` : '#/team')
}
</script>

<style scoped>
.ah-today { padding: 0; overflow: hidden; }
.ah-today-head { padding: 16px 16px 12px; }
.ah-today-body { padding: 0 16px 16px; }
.ah-today-section { padding: 14px 16px; border-top: 1px solid var(--ah-border); }
.ah-today-foot { padding: 10px 12px 10px 16px; border-top: 1px solid var(--ah-border); background: var(--ah-surface); }
.ah-summary { font-size: 15px; line-height: 1.5; }
.ah-label { font-size: 11px; font-weight: 600; letter-spacing: 0.06em; text-transform: uppercase; color: var(--ah-muted); }
.ah-steps { gap: 6px; }
.ah-step { display: flex; align-items: center; justify-content: center; gap: 6px; padding: 6px 8px; border-radius: 10px; background: var(--ah-surface); color: var(--ah-muted); font-size: 12.5px; font-weight: 500; }
.ah-step.is-now { background: var(--ah-accent-soft); color: var(--ah-link); }
.ah-step.is-done { color: var(--q-positive); }
.ah-board { display: grid; grid-template-columns: repeat(auto-fit, minmax(170px, 1fr)); gap: 1px; background: var(--ah-border); border: 1px solid var(--ah-border); border-radius: 12px; overflow: hidden; font-size: 13.5px; }
.ah-board-cell { background: var(--ah-card); padding: 10px 12px; display: flex; flex-direction: column; gap: 4px; min-width: 0; }
.ah-board-cell.is-now { background: var(--ah-accent-soft); }
.ah-board-item { line-height: 1.35; }
.ah-top { padding: 8px 0; }
.ah-top + .ah-top { border-top: 1px dashed var(--ah-border); }
.ah-num { flex: none; width: 24px; height: 24px; border-radius: 8px; display: grid; place-items: center; font-size: 12px; font-weight: 700; color: var(--ah-link); background: var(--ah-accent-soft); font-variant-numeric: tabular-nums; }
.ah-chip { flex: none; font-size: 12px; color: var(--ah-muted); background: var(--ah-surface); border-radius: 999px; padding: 2px 9px; font-variant-numeric: tabular-nums; white-space: nowrap; }
.ah-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(240px, 1fr)); gap: 16px 24px; }
.ah-line { line-height: 1.45; }
.ah-task { padding: 6px 8px; margin: 0 -8px; border-radius: 10px; }
.ah-task:hover { background: var(--ah-surface); }
.ah-link-row { color: inherit; text-decoration: none; padding: 6px 8px; margin: 0 -8px; border-radius: 10px; }
.ah-link-row:hover { background: var(--ah-surface); }
.ah-clamp3 { display: -webkit-box; -webkit-line-clamp: 3; -webkit-box-orient: vertical; overflow: hidden; overflow-wrap: anywhere; }
.ah-clamp2 { display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; overflow-wrap: anywhere; }
</style>
