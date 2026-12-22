<template>
  <q-page class="ah-page" style="max-width: 880px">
    <div class="ah-page-head row items-start no-wrap q-gutter-x-sm">
      <div class="col">
        <div class="text-h6 text-weight-bold">Tasks</div>
        <div class="text-body2 text-muted">New review comments on your PRs start on their own{{ s?.autoStart?.assigned ? ', and so does every ticket newly assigned to you' : s?.autoStart?.aiReady ? ', and so do tickets labelled ai-ready' : '' }}.{{ s?.autoStart?.assigned ? '' : ' Other tickets wait for Start.' }} Each task gets its own chat and worktree. Nothing is committed, pushed or posted until you say so in that chat.</div>
      </div>
      <q-btn flat dense no-caps size="sm" class="ah-ghost" icon="refresh" label="Check Jira" :loading="busy === 'poll'" @click="poll" />
    </div>

    <q-skeleton v-if="!s" type="rect" height="160px" animation="wave" />
    <template v-else>
      <div class="ah-card q-pa-md text-body2 q-mb-lg column q-gutter-y-xs">
        <div><b>Builders:</b> {{ running.length }} of {{ s.slots }} working<span class="text-muted"> · {{ s.freeGb }} GB memory free (a second builder needs {{ s.minFreeGb }} GB)</span></div>
        <div><b>Browser:</b> <template v-if="s.browser.chatId"><a :href="`#/chat/${s.browser.chatId}`">{{ s.browser.title }}</a> is testing<span v-if="s.browser.waiting.length" class="text-muted">; waiting: {{ s.browser.waiting.join(', ') }}</span></template><span v-else class="text-muted">free</span></div>
        <div><b>Answer agent:</b> <span :class="asking.length ? '' : 'text-muted'">{{ asking.length ? 'answering a question' : 'free' }}</span></div>
        <div v-if="!s.jira" class="text-warning">Tickets: add JIRA_API_TOKEN to .env so Agent Hub can see tickets assigned to you.</div>
        <div v-else-if="s.ticketsError" class="text-negative">Jira: {{ s.ticketsError }}</div>
      </div>

      <!-- a question for the answer agent; ones people ask in Google Chat come by themselves while the Brain is on -->
      <div class="ah-card q-pa-md q-mb-lg column q-gutter-y-sm">
        <div class="text-body2"><b>Ask a question</b> <span class="text-muted">· the answer agent checks the code on develop, the databases and Jira, read-only, before any builder. Questions people ask you in Google Chat come here by themselves while the Brain is on.</span></div>
        <div class="row no-wrap items-end q-gutter-x-sm">
          <q-input v-model="question" class="col" type="textarea" autogrow outlined dense placeholder="Why does vehicle 1234 show no trips today?" :input-style="{ maxHeight: '30vh' }" @keydown.ctrl.enter="askNow" />
          <q-btn unelevated rounded no-caps color="primary" icon="help" label="Ask" :loading="busy === 'ask'" :disable="!question.trim()" @click="askNow" />
        </div>
      </div>

      <!-- the day in numbers, to tune the flow from evidence -->
      <div v-if="report" class="ah-card q-pa-md text-body2 q-mb-lg column q-gutter-y-xs">
        <div class="row items-center no-wrap">
          <b class="col">Today in numbers</b>
          <q-btn flat round dense size="sm" icon="refresh" class="ah-ghost" aria-label="Refresh the numbers" :loading="busy === 'report'" @click="loadReport" />
          <q-btn flat round dense size="sm" :icon="showReport ? 'expand_less' : 'expand_more'" class="ah-ghost" :aria-label="showReport ? 'Hide the tasks' : 'Show the tasks'" @click="showReport = !showReport" />
        </div>
        <div class="text-muted">Agent Hub ${{ report.totals.agentHub.toFixed(2) }} · tasks ${{ report.totals.tasks.toFixed(2) }} · Brain ${{ report.totals.brain.toFixed(2) }} ({{ report.totals.brainSessions }} {{ report.totals.brainSessions === 1 ? 'session' : 'sessions' }}) · learner ${{ report.totals.learner.toFixed(2) }} ({{ report.totals.learnerRuns }} {{ report.totals.learnerRuns === 1 ? 'run' : 'runs' }}) · your chats ${{ report.totals.yourChats.toFixed(2) }}</div>
        <template v-if="showReport">
          <div v-for="r in report.tasks" :key="r.id" class="row no-wrap items-baseline q-gutter-x-sm text-caption">
            <span class="col ellipsis">{{ r.title }}</span>
            <span class="text-muted">${{ r.costUsd.toFixed(2) }} · review ×{{ r.reviewRounds }} · QA ×{{ r.qaRuns }}<template v-if="r.minutesToCommit !== null"> · committed after {{ r.minutesToCommit }} min</template></span>
          </div>
          <div v-if="!report.tasks.length" class="text-caption text-muted">No task worked today yet.</div>
          <div class="text-caption text-muted">A task's cost is its chat's total so far, including earlier days.</div>
        </template>
      </div>

      <section v-for="g in groups" :key="g.key" class="q-mb-lg">
        <div class="ah-section-title">{{ g.label }} <span class="ah-chip q-ml-xs">{{ g.items.length }}</span></div>
        <div class="ah-card ah-list">
          <div v-for="t in g.items" :key="t.id" class="ah-row column no-wrap q-gutter-y-xs">
            <div class="row no-wrap items-center q-gutter-x-sm">
              <span class="ah-pill is-small" :class="(TASK_STATUS[t.status] || {}).cls">{{ t.working ? (t.phaseLabel || 'Working') : (TASK_STATUS[t.status] || {}).label || t.status }}</span>
              <a v-if="t.chatId" class="col ellipsis text-body2 text-weight-medium" :href="`#/chat/${t.chatId}`">{{ t.title }}</a>
              <span v-else class="col ellipsis text-body2 text-weight-medium">{{ t.title }}</span>
              <span v-if="t.costUsd" class="text-caption text-muted">${{ t.costUsd.toFixed(2) }}</span>
              <span class="text-caption text-muted">{{ ago(t.finishedAt || t.startedAt || t.createdAt, true) }}</span>
            </div>
            <div class="text-caption text-muted ah-clamp-2">{{ line(t) }}</div>
            <div v-if="t.status === 'offered'" class="row q-gutter-sm">
              <q-btn unelevated rounded dense no-caps color="primary" icon="play_arrow" label="Start" class="q-px-sm" :loading="busy === t.id" @click="start(t, 'build')" />
              <q-btn flat dense no-caps class="ah-ghost" icon="search" label="Investigate first" @click="start(t, 'investigate')" />
              <q-btn flat dense no-caps class="ah-ghost" label="Not now" @click="notNow(t)" />
            </div>
          </div>
        </div>
      </section>

      <section v-if="otherTickets.length" class="q-mb-lg">
        <div class="ah-section-title">Your other open tickets <span class="ah-chip q-ml-xs">{{ otherTickets.length }}</span></div>
        <div class="ah-card ah-list">
          <div v-for="k in otherTickets" :key="k.key" class="ah-row row no-wrap items-center q-gutter-x-sm">
            <div class="col" style="min-width: 0">
              <div class="text-body2 ellipsis"><a :href="k.url" target="_blank">{{ k.key }}</a> {{ k.summary }}</div>
              <div class="text-caption text-muted">{{ k.status }} · {{ k.priority || 'no priority' }}<template v-if="k.labels.length"> · {{ k.labels.join(', ') }}</template></div>
            </div>
            <a v-if="k.pr" :href="k.pr.url" target="_blank" class="text-caption">PR #{{ k.pr.id }}<q-tooltip>In review: new comments on it start a task by themselves</q-tooltip></a>
            <template v-else>
              <q-btn flat dense no-caps color="primary" label="Start" :loading="busy === k.key" @click="startTicket(k, 'build')" />
              <q-btn flat round dense size="sm" icon="search" class="ah-ghost" :aria-label="`Investigate ${k.key}`" @click="startTicket(k, 'investigate')"><q-tooltip>Investigate first</q-tooltip></q-btn>
            </template>
          </div>
        </div>
        <div class="text-caption text-muted q-mt-xs q-mx-xs">Checked {{ s.ticketsAt ? ago(s.ticketsAt) : 'not yet' }}.</div>
      </section>

      <div v-if="!groups.length && !otherTickets.length" class="column items-center text-muted q-pa-xl text-center">
        <q-icon name="task_alt" size="44px" class="q-mb-sm" style="opacity: 0.5" />
        No tasks yet. The next review comment on one of your PRs starts one.
      </div>
    </template>
  </q-page>
</template>

<script setup>
import { useQuasar } from 'quasar'
import { computed, onMounted, ref, watch } from 'vue'
import { TASK_STATUS, ago, api, state } from '../store.js'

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
  $q.notify({ type: 'positive', message: 'The answer agent is on it. Its answer comes up under Waiting for you.' })
})
const groups = computed(() => [
  { key: 'you', label: 'Waiting for you', items: tasks.value.filter(t => ['ready', 'question', 'blocked', 'failed'].includes(t.status) && !t.working) },
  { key: 'new', label: 'New tickets for you', items: tasks.value.filter(t => t.status === 'offered') },
  { key: 'working', label: 'Working', items: tasks.value.filter(t => t.status === 'running' || (t.working && t.status !== 'queued')) },
  { key: 'queued', label: 'Queued', items: tasks.value.filter(t => t.status === 'queued') },
  { key: 'done', label: 'Done', items: tasks.value.filter(t => ['done', 'closed'].includes(t.status)).slice(0, 8) }
].filter(g => g.items.length))
// tickets without a task: the ones you can start first, the ones already in review (a PR) after
const otherTickets = computed(() => (s.value?.tickets || []).filter(k => !k.taskId).sort((a, b) => !!a.pr - !!b.pr))

const line = t => {
  if (['queued', 'offered'].includes(t.status) && t.note) return t.note
  if (t.status === 'offered') return [t.ticketInfo?.status, t.ticketInfo?.priority, ...(t.ticketInfo?.labels || [])].filter(Boolean).join(' · ')
  if (t.status === 'question' && t.result?.question) return t.result.question
  if (t.error) return t.error
  if (t.result?.summary) return t.result.summary
  if (t.result?.answer) return `${t.result.needsBuilder ? 'Needs a builder. ' : ''}${t.result.answer}`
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
const notNow = t => run(t.id, () => api(`/api/tasks/${t.id}/close`, { method: 'POST' }))
const startTicket = (k, mode) => run(k.key, () => api(`/api/tickets/${k.key}/start`, { method: 'POST', body: { mode } }))
</script>

<style scoped>
.ah-clamp-2 { display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; overflow-wrap: anywhere; }
</style>
