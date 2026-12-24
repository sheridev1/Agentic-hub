<template>
  <q-page class="ah-page" style="max-width: 1040px">
    <div class="ah-page-head">
      <div class="col">
        <h1>Work</h1>
        <p>Everything the assistant is doing for you. Nothing is published or sent until you approve it.</p>
      </div>
      <q-btn flat dense no-caps class="ah-ghost" icon="refresh" label="Refresh" :loading="busy === 'poll'" @click="poll" />
    </div>

    <q-skeleton v-if="!s" type="rect" height="160px" animation="wave" />
    <template v-else>
      <jira-note v-if="!s.jira" />
      <div v-else-if="s.ticketsError" class="ah-alert is-error q-mb-md">Tickets could not be loaded: {{ s.ticketsError }}</div>

      <div ref="tabBar" class="ah-tabs q-mb-md" role="tablist" aria-label="Work by status">
        <button v-for="g in tabs" :key="g.key" type="button" role="tab" :aria-selected="tab === g.key" :class="{ 'is-on': tab === g.key }" @click="go(`#/tasks/${g.key}`)">{{ g.label }} <span>{{ g.n }}</span></button>
      </div>

      <section v-for="g in groups.filter(x => x.key === tab)" :key="g.key" class="q-mb-lg">
        <div v-if="g.items.length" class="ah-card ah-list">
          <div v-for="t in g.items.slice(0, limit)" :key="t.id" class="ah-row ah-work">
            <div class="ah-work-main">
              <div class="ah-work-title" :title="t.title">
                <a v-if="t.chatId" :href="`#/chat/${t.chatId}`">{{ taskTitle(t).text }}</a><span v-else>{{ taskTitle(t).text }}</span>
              </div>
              <div class="ah-ref">{{ [taskTitle(t).key, ago(t.finishedAt || t.startedAt || t.createdAt), t.costUsd && `$${t.costUsd.toFixed(2)}`].filter(Boolean).join(' · ') }}</div>
              <div class="ah-clamp-2 text-body2 text-muted">{{ plain(line(t)) }}</div>
            </div>
            <div class="ah-work-side">
              <span class="ah-pill is-small" :class="taskPill(t).cls">{{ t.working && !t.stopAsk ? (t.phaseLabel || 'In progress') : taskPill(t).label }}</span>
              <q-btn v-if="stoppable(t)" flat dense no-caps text-color="negative" icon="stop_circle" label="Stop" class="ah-btn-quiet q-px-sm" :aria-label="`Stop ${t.title}`" :loading="busy === t.id" @click="stop(t)" />
              <q-btn v-else-if="t.held && t.status === 'question'" flat dense no-caps text-color="primary" icon="play_circle" label="Start again" class="ah-btn-quiet q-px-sm" :loading="busy === t.id" @click="start(t)" />
              <template v-else-if="t.status === 'offered'">
                <q-btn v-if="t.found?.prs?.length" flat dense no-caps class="ah-btn-quiet q-px-sm" :label="`PR #${t.found.prs[0].id}`" :aria-label="`See PR #${t.found.prs[0].id}`" style="white-space: nowrap" :href="t.found.prs[0].url" target="_blank" rel="noopener" />
                <q-btn v-if="t.found" flat dense no-caps class="ah-btn-quiet q-px-sm" label="Start anyway" style="white-space: nowrap" :loading="busy === t.id" @click="start(t, 'build')" />
                <q-btn v-else unelevated dense no-caps color="primary" label="Start" class="q-px-md" :loading="busy === t.id" @click="start(t, 'build')" />
                <q-btn flat round dense icon="more_horiz" class="ah-ghost" aria-label="More choices"><q-menu auto-close><q-list style="min-width: 180px">
                  <q-item clickable @click="start(t, 'investigate')"><q-item-section>Investigate first</q-item-section></q-item>
                  <q-item clickable @click="notNow(t)"><q-item-section>Not now</q-item-section></q-item>
                </q-list></q-menu></q-btn>
              </template>
              <q-btn v-else-if="t.chatId" flat dense no-caps label="Open" class="ah-btn-quiet q-px-sm" :href="`#/chat/${t.chatId}`" />
            </div>
          </div>
          <q-btn v-if="g.items.length > limit" flat no-caps class="ah-ghost full-width" :label="`Show more (${g.items.length - limit} left)`" @click="limit += 20" />
        </div>
        <div v-else class="ah-card ah-empty">{{ g.empty }}</div>
      </section>

      <!-- a question for the answer agent; ones people ask in Google Chat come by themselves while the Brain is on -->
      <div v-if="tab === 'messages'" class="ah-card q-pa-md q-mb-lg column q-gutter-y-sm">
        <label for="ah-q" class="text-body2 text-weight-bold">Ask a question about the product or its data</label>
        <div class="row no-wrap items-end q-gutter-x-sm">
          <q-input id="ah-q" v-model="question" class="col" type="textarea" autogrow outlined dense placeholder="Why does vehicle 1234 show no trips today?" :input-style="{ maxHeight: '30vh' }" @keydown.ctrl.enter="askNow" />
          <q-btn unelevated rounded no-caps color="primary" label="Ask" :loading="busy === 'ask'" :disable="!question.trim()" @click="askNow" />
        </div>
      </div>

      <section v-if="tab === 'tickets'" class="q-mb-lg">
        <div class="ah-card ah-list">
          <div v-for="k in otherTickets" :key="k.key" class="ah-row row no-wrap items-center q-gutter-x-sm">
            <div class="col" style="min-width: 0">
              <div class="ah-work-title" :title="k.summary"><a :href="k.url" target="_blank" rel="noopener">{{ niceTitle(`${k.key} ${k.summary}`).text }}</a></div>
              <div class="ah-ref">{{ k.key }} · {{ k.status }} · {{ k.priority || 'No' }} priority</div>
            </div>
            <a v-if="k.pr" :href="k.pr.url" target="_blank" class="text-caption">PR #{{ k.pr.id }}<q-tooltip>In review: new comments on it start a task by themselves</q-tooltip></a>
            <template v-else>
              <q-btn flat dense no-caps text-color="primary" label="Start" class="ah-btn-quiet q-px-sm" :loading="busy === k.key" @click="startTicket(k, 'build')" />
              <q-btn flat round dense size="sm" icon="search" class="ah-ghost" :aria-label="`Investigate ${k.key}`" @click="startTicket(k, 'investigate')"><q-tooltip>Investigate first</q-tooltip></q-btn>
            </template>
          </div>
        </div>
        <div class="text-caption text-muted q-mt-xs q-mx-xs">Checked {{ s.ticketsAt ? ago(s.ticketsAt) : 'not yet' }}.</div>
      </section>

      <details class="text-body2">
        <summary class="text-muted">System details</summary>
        <div class="ah-card q-pa-md q-mt-sm column q-gutter-y-xs">
          <div>Tasks at once: {{ running.length }} of {{ s.slots }} in use <span class="text-muted">· {{ s.freeGb }} GB memory free, a second task needs {{ s.minFreeGb }} GB</span></div>
          <div>Test browser: <template v-if="s.browser.chatId"><a :href="`#/chat/${s.browser.chatId}`">{{ s.browser.title }}</a><span v-if="s.browser.waiting.length" class="text-muted">; waiting: {{ s.browser.waiting.join(', ') }}</span></template><template v-else>free</template></div>
          <div>Questions: {{ asking.length ? 'answering one now' : 'free' }}</div>
        </div>
      <!-- the day in numbers, to tune the flow from evidence -->
      <div v-if="report" class="ah-card q-pa-md text-body2 q-mt-md column q-gutter-y-xs">
        <div class="row items-center no-wrap">
          <b class="col">Today's AI cost</b>
          <q-btn flat round dense size="sm" icon="refresh" class="ah-ghost" aria-label="Refresh the numbers" :loading="busy === 'report'" @click="loadReport" />
          <q-btn flat round dense size="sm" :icon="showReport ? 'expand_less' : 'expand_more'" class="ah-ghost" :aria-label="showReport ? 'Hide the tasks' : 'Show the tasks'" @click="showReport = !showReport" />
        </div>
        <div class="text-muted">Agent Hub ${{ report.totals.agentHub.toFixed(2) }} · tasks ${{ report.totals.tasks.toFixed(2) }} · planner ${{ report.totals.brain.toFixed(2) }} ({{ report.totals.brainSessions }} {{ report.totals.brainSessions === 1 ? 'session' : 'sessions' }}) · learning ${{ report.totals.learner.toFixed(2) }} ({{ report.totals.learnerRuns }} {{ report.totals.learnerRuns === 1 ? 'run' : 'runs' }}) · your chats ${{ report.totals.yourChats.toFixed(2) }}</div>
        <template v-if="showReport">
          <div v-for="r in report.tasks" :key="r.id" class="row no-wrap items-baseline q-gutter-x-sm text-caption">
            <span class="col ellipsis">{{ r.title }}</span>
            <span class="text-muted">${{ r.costUsd.toFixed(2) }} · review ×{{ r.reviewRounds }} · QA ×{{ r.qaRuns }}<template v-if="r.minutesToCommit !== null"> · committed after {{ r.minutesToCommit }} min</template></span>
          </div>
          <div v-if="!report.tasks.length" class="text-caption text-muted">No task worked today yet.</div>
          <div class="text-caption text-muted">A task's cost is its chat's total so far, including earlier days.</div>
        </template>
      </div>

      </details>
    </template>
  </q-page>
</template>

<script setup>
import { useQuasar } from 'quasar'
import { computed, nextTick, onMounted, ref, watch } from 'vue'
import { ago, api, go, niceTitle, plain, state, stoppable, taskPill, taskTitle } from '../store.js'
import JiraNote from './JiraNote.vue'

const $q = useQuasar()
const busy = ref('')
const s = computed(() => state.tasks)
const tasks = computed(() => s.value?.tasks || [])
const running = computed(() => tasks.value.filter(t => t.status === 'running' && t.kind !== 'ask'))
const asking = computed(() => tasks.value.filter(t => t.status === 'running' && t.kind === 'ask'))
const question = ref('')
const askNow = () => question.value.trim() && run('ask', async () => {
  await api('/api/tasks/ask', { method: 'POST', body: { text: question.value.trim() } })
  question.value = ''
  $q.notify({ type: 'positive', message: 'Looking into it. The answer appears under Messages.' })
})
const waiting = t => ['ready', 'question', 'blocked', 'failed'].includes(t.status) && !t.working
// Chat and Jira messages apart from code work: two different jobs for the user, and one long list hid both
const groups = computed(() => [
  { key: 'review', label: 'To review', empty: 'No finished work is waiting for you.', items: tasks.value.filter(t => t.status === 'offered' || (waiting(t) && t.kind !== 'ask')) },
  { key: 'messages', label: 'Messages', empty: 'No messages are waiting for you.', items: tasks.value.filter(t => waiting(t) && t.kind === 'ask') },
  { key: 'active', label: 'In progress', empty: 'Nothing is in progress.', items: tasks.value.filter(t => t.status === 'running' || (t.working && t.status !== 'queued')) },
  { key: 'queued', label: 'Queued', empty: 'Nothing is queued.', items: tasks.value.filter(t => t.status === 'queued') },
  { key: 'done', label: 'Done', empty: 'Nothing finished yet.', items: tasks.value.filter(t => ['done', 'closed'].includes(t.status)).slice(0, 30) }
])
// tickets without a task: the ones you can start first, the ones already in review (a PR) after
const otherTickets = computed(() => (s.value?.tickets || []).filter(k => !k.taskId).sort((a, b) => !!a.pr - !!b.pr))
const tabs = computed(() => [...groups.value.map(g => ({ key: g.key, label: g.label, n: g.items.length })), { key: 'tickets', label: 'Not started', n: otherTickets.value.length }])
// on a phone the tabs scroll sideways: the chosen one is always in view
const tabBar = ref(null)
watch([() => state.route.id, tabBar], async () => { await nextTick(); tabBar.value?.querySelector('.is-on')?.scrollIntoView({ inline: 'center', block: 'nearest' }) }, { immediate: true })
const tab = computed(() => tabs.value.some(g => g.key === state.route.id) ? state.route.id : 'review')
const limit = ref(20)
watch(tab, () => { limit.value = 20 })

const line = t => {
  if (['queued', 'offered'].includes(t.status) && t.note) return t.note
  if (t.status === 'offered') return [t.ticketInfo?.status, t.ticketInfo?.priority, ...(t.ticketInfo?.labels || [])].filter(Boolean).join(' · ')
  if (t.status === 'question' && t.result?.question) return t.result.question
  if (t.error) return t.error
  if (t.result?.summary) return t.result.summary
  if (t.result?.answer) return `${t.result.needsBuilder ? 'Needs more work. ' : ''}${t.result.answer}`
  return t.log?.at(-1)?.text || ''
}
const fail = e => $q.notify({ type: 'negative', message: e.message })

async function run (key, fn) {
  busy.value = key
  try { await fn() } catch (e) { fail(e) } finally { busy.value = '' }
}
const report = ref(null)
const showReport = ref(false)
const loadReport = () => run('report', async () => { report.value = await api('/api/tasks/report') })
onMounted(loadReport)
// fresh numbers when a task finishes a run
watch(() => tasks.value.filter(t => !t.working).length, () => api('/api/tasks/report').then(r => { report.value = r }, () => {}))
const poll = () => run('poll', async () => { state.tasks = await api('/api/tasks/poll', { method: 'POST' }) })
const start = (t, mode) => run(t.id, () => api(`/api/tasks/${t.id}/start`, { method: 'POST', body: { mode } }))
const stop = t => run(t.id, () => api(`/api/tasks/${t.id}/stop`, { method: 'POST' }))
const notNow = t => run(t.id, () => api(`/api/tasks/${t.id}/close`, { method: 'POST' }))
const startTicket = (k, mode) => run(k.key, () => api(`/api/tickets/${k.key}/start`, { method: 'POST', body: { mode } }))
</script>

<style scoped>
.ah-work { display: flex; align-items: flex-start; gap: 16px; }
.ah-work-main { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 4px; }
.ah-work-title { font-size: 15px; font-weight: 600; line-height: 1.4; overflow-wrap: anywhere; }
.ah-work-title a { color: var(--ah-ink); }
.ah-work-side { flex: none; display: flex; align-items: center; gap: 8px; }
@media (max-width: 599px) { .ah-work { flex-direction: column; gap: 10px; } .ah-work-side { width: 100%; justify-content: space-between; } }
summary { cursor: pointer; }
.ah-clamp-2 { display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; overflow-wrap: anywhere; }
</style>
