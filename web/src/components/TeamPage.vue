<template>
  <q-page class="ah-page">
    <div class="ah-page-head">
      <div class="text-h6 text-weight-bold">Team</div>
      <div class="text-body2 text-muted">Readers fetch, the verifier checks, the Brain decides, builders build, the learner learns from what got past us.</div>
    </div>

    <div v-if="!b?.enabled" class="ah-card q-pa-md text-body2">The Brain is off. Turn it on from the Today card on Home.</div>

    <template v-else>
      <div class="ah-team-grid">
        <!-- left: people -->
        <div class="column no-wrap q-gutter-y-lg">
          <section>
            <div class="ah-section-title">Readers</div>
            <div class="ah-card ah-list">
              <div v-for="r in READERS" :key="r.key" class="ah-row row no-wrap items-start q-gutter-x-sm">
                <span class="ah-led" :class="led(r.key)" />
                <div class="col" style="min-width: 0">
                  <div class="text-body2 text-weight-medium">{{ r.label }} <span class="text-caption text-muted text-weight-regular">· {{ r.what }}</span></div>
                  <div class="text-caption" :class="b.readers[r.key]?.ok === false ? 'text-negative' : 'text-muted'">{{ readerLine(r.key) }}</div>
                </div>
                <span class="ah-chip">{{ r.model }}</span>
              </div>
            </div>
          </section>

          <section>
            <div class="row items-center no-wrap q-gutter-x-sm">
              <div class="ah-section-title col">Logins</div>
              <q-btn flat dense no-caps size="sm" class="ah-ghost" icon="refresh" label="Check again" :loading="loginsBusy" @click="loadLogins(true)" />
            </div>
            <div class="ah-card ah-list">
              <div v-if="!loginsData" class="ah-row text-body2 text-muted">{{ loginsError || 'Checking each sign-in…' }}</div>
              <div v-for="i in loginsData?.items || []" :key="i.key" class="ah-row row no-wrap items-start q-gutter-x-sm">
                <span class="ah-led" :class="i.ok === true ? 'is-ok' : i.ok === false ? 'is-bad' : i.ok === 'partial' ? 'is-warn' : ''" />
                <div class="col" style="min-width: 0">
                  <div class="text-body2 text-weight-medium">{{ i.label }} <span class="text-caption text-muted text-weight-regular">· {{ i.what }}</span></div>
                  <div class="text-caption" :class="i.ok === false ? 'text-negative' : 'text-muted'" style="overflow-wrap: anywhere">{{ i.state }}</div>
                  <div v-if="i.fix && i.ok !== true" class="text-caption">{{ i.fix }}</div>
                </div>
              </div>
            </div>
          </section>

          <section v-if="d">
            <div class="ah-section-title">Verifier <span class="ah-chip q-ml-xs">{{ modelLabel(b.models.verifier) }}</span></div>
            <div class="ah-stats">
              <div class="ah-card ah-stat"><div class="ah-stat-n text-positive">{{ d.counts.verified }}</div><div class="ah-stat-l">verified</div></div>
              <div class="ah-card ah-stat"><div class="ah-stat-n" :class="d.counts.stale && 'text-warning'">{{ d.counts.stale }}</div><div class="ah-stat-l">changed since</div></div>
              <div class="ah-card ah-stat"><div class="ah-stat-n" :class="d.counts.wrong && 'text-negative'">{{ d.counts.wrong }}</div><div class="ah-stat-l">wrong</div></div>
              <div class="ah-card ah-stat"><div class="ah-stat-n" :class="d.counts.unverified && 'text-warning'">{{ d.counts.unverified }}</div><div class="ah-stat-l">couldn't check</div></div>
            </div>
          </section>

          <section v-if="d">
            <div class="ah-section-title">Brain <span class="ah-chip q-ml-xs">{{ modelLabel(b.models.brain) }}</span></div>
            <div class="ah-card ah-list">
              <div class="ah-row row no-wrap items-center q-gutter-x-sm">
                <q-icon name="psychology" size="20px" class="text-primary" />
                <div class="col text-body2 text-weight-medium">{{ STAGES[d.stage]?.label || d.stage }}</div>
                <q-btn v-if="d.brainChatId" flat dense no-caps size="sm" class="ah-ghost" icon="forum" label="Open chat" @click="go(`#/chat/${d.brainChatId}`)" />
              </div>
              <div v-if="d.state?.now" class="ah-row text-body2"><span class="ah-k">Now</span>{{ d.state.now }}</div>
              <div v-if="d.state?.next?.length" class="ah-row text-body2"><span class="ah-k">Next</span>{{ d.state.next.join(' · ') }}</div>
              <div v-if="d.state?.waiting?.length" class="ah-row text-body2"><span class="ah-k">Waiting on</span>{{ d.state.waiting.join(' · ') }}</div>
              <q-expansion-item v-if="d.journal.length" dense switch-toggle-side :label="`${d.journal.length} decision${d.journal.length === 1 ? '' : 's'} today`" header-class="text-caption text-muted">
                <div class="ah-scrollbox" style="max-height: 260px">
                  <div v-for="(j, i) in [...d.journal].reverse()" :key="i" class="ah-row text-caption row no-wrap q-gutter-x-sm"><span class="text-muted" style="flex: none">{{ time(j.ts) }}</span><span class="col">{{ j.text }}</span></div>
                </div>
              </q-expansion-item>
            </div>
          </section>

          <section v-if="d">
            <div class="ah-section-title">Builders and checkers <span class="ah-chip q-ml-xs">{{ modelLabel(b.models.builder) }} · {{ modelLabel(b.models.checker) }}</span></div>
            <div class="ah-card ah-list">
              <div v-if="!tasks.length" class="ah-row text-body2 text-muted">No tasks yet.</div>
              <div v-for="t in tasks" :key="t.id" class="ah-row row no-wrap items-center q-gutter-x-sm">
                <span class="ah-pill is-small" :class="TASK[t.status]?.cls">{{ TASK[t.status]?.label || t.status }}</span>
                <div class="col" style="min-width: 0">
                  <div class="ellipsis text-body2">{{ t.title }}</div>
                  <div v-if="t.check || t.error || t.result" class="text-caption text-muted ellipsis">{{ t.error || (t.check ? `Checker: ${t.check.criteria.filter(c => c.met).length}/${t.check.criteria.length} criteria met` : t.result?.summary) }}</div>
                </div>
                <q-btn v-if="['running', 'checking'].includes(t.status)" flat dense no-caps size="sm" color="negative" label="Stop" @click="stop(t)" />
                <q-btn v-if="t.chatId" flat dense no-caps size="sm" class="ah-ghost" label="Builder" @click="go(`#/chat/${t.chatId}`)" />
                <q-btn v-if="t.checkerChatId" flat dense no-caps size="sm" class="ah-ghost" label="Checker" @click="go(`#/chat/${t.checkerChatId}`)" />
              </div>
            </div>
          </section>

          <section>
            <div class="row items-center no-wrap q-gutter-x-sm">
              <div class="ah-section-title col">Lessons <span class="ah-chip q-ml-xs">{{ b.lessons?.length || 0 }}</span> <span class="ah-chip">Learner · {{ modelLabel(b.learning?.model) }}</span></div>
              <q-btn flat dense no-caps size="sm" class="ah-ghost" icon="history_edu" label="Learn from past reviews" :loading="backfilling" @click="learnPast" />
            </div>
            <div class="ah-card ah-list">
              <div v-if="b.learning?.working || b.learning?.queued?.length" class="ah-row row no-wrap items-center q-gutter-x-sm">
                <q-spinner-dots v-if="b.learning.working" size="18px" color="primary" />
                <div class="col text-caption" style="min-width: 0">
                  <span v-if="b.learning.working">Learning from {{ b.learning.working.title }}</span>
                  <span v-if="b.learning.queued.length" class="text-muted">{{ b.learning.working ? ' · ' : '' }}{{ b.learning.queued.length }} waiting</span>
                </div>
                <q-btn v-if="b.learning.working?.chatId" flat dense no-caps size="sm" class="ah-ghost" label="Open" @click="go(`#/chat/${b.learning.working.chatId}`)" />
              </div>
              <div class="row items-center q-pa-sm ah-facts-bar">
                <q-btn-toggle v-model="lessonFilter" unelevated rounded no-caps dense toggle-color="primary" color="transparent" text-color="grey-7" class="ah-seg" :options="LESSON_FILTERS" />
              </div>
              <div class="ah-scrollbox" style="max-height: 420px">
                <div v-if="!shownLessons.length" class="ah-row text-body2 text-muted">{{ lessonFilter === 'brain' ? 'When you drop a task, discard or edit a draft, or correct the Brain in chat, it writes the rule here and follows it on later days.' : 'When a reviewer comments on one of your PRs, a check fails, or a preview misses its ticket, the learner writes what should have caught it. Builders and the checker follow these lessons.' }}</div>
                <div v-for="l in shownLessons" :key="l.id" class="ah-row row no-wrap items-start q-gutter-x-sm">
                  <q-icon :name="LESSON_ICON[l.origin] || 'school'" size="16px" class="text-primary" style="margin-top: 3px"><q-tooltip>{{ LESSON_FROM[l.origin] || 'Lesson' }}</q-tooltip></q-icon>
                  <div class="col" style="min-width: 0">
                    <div class="text-body2">{{ l.text }}</div>
                    <div class="text-caption text-muted">
                      For {{ l.for.join(', ') }}<template v-if="l.area"> · <code>{{ l.area }}</code></template>
                      <template v-if="l.hits > 1"> · <span class="text-warning">came up {{ l.hits }}×</span></template>
                      <template v-if="l.caught"> · <span class="text-positive">caught {{ l.caught }}× before a PR</span></template>
                      <template v-if="l.missedBy && l.missedBy !== 'unknown'"> · missed by {{ l.missedBy }}</template>
                    </div>
                    <div v-if="l.why" class="text-caption text-muted ah-clamp"><a v-if="l.url" :href="l.url" target="_blank" rel="noopener" class="ah-link">{{ l.why }}</a><span v-else>{{ l.why }}</span></div>
                  </div>
                  <q-btn flat round dense size="sm" icon="close" class="ah-ghost" aria-label="Forget this lesson" @click="forget(l)"><q-tooltip>Forget</q-tooltip></q-btn>
                </div>
              </div>
              <q-expansion-item v-if="b.learning?.runs?.length" dense switch-toggle-side :label="`Last ${b.learning.runs.length} learner run${b.learning.runs.length === 1 ? '' : 's'}`" header-class="text-caption text-muted">
                <div class="ah-scrollbox" style="max-height: 240px">
                  <div v-for="(r, i) in b.learning.runs" :key="i" class="ah-row text-caption row no-wrap items-start q-gutter-x-sm">
                    <span class="text-muted" style="flex: none">{{ ago(r.at, true) }}</span>
                    <div class="col" style="min-width: 0">
                      <div class="ellipsis">{{ r.title }}</div>
                      <div :class="r.error ? 'text-negative' : 'text-muted'">{{ r.error ? `Failed: ${r.error}` : runLine(r) }}</div>
                    </div>
                    <q-btn v-if="r.chatId" flat dense no-caps size="sm" class="ah-ghost" label="Open" @click="go(`#/chat/${r.chatId}`)" />
                  </div>
                </div>
              </q-expansion-item>
            </div>
          </section>

          <section>
            <div class="row items-center no-wrap q-gutter-x-sm">
              <div class="ah-section-title col">Token use <span class="ah-chip q-ml-xs">last {{ usageDays }} days</span></div>
              <q-btn-toggle v-model="usageDays" unelevated rounded no-caps dense toggle-color="primary" color="transparent" text-color="grey-7" class="ah-seg" :options="[{ value: 7, label: '7d' }, { value: 14, label: '14d' }, { value: 30, label: '30d' }]" />
            </div>
            <div class="ah-card ah-list">
              <div v-if="!usageData" class="ah-row text-body2 text-muted">{{ usageError || 'Reading Claude Code\'s session logs…' }}</div>
              <template v-else>
                <div class="ah-usage-grid ah-row">
                  <div></div><div class="ah-k2">Sessions</div><div class="ah-k2">New tokens</div><div class="ah-k2">Cache reads</div>
                  <template v-for="g in USAGE_GROUPS" :key="g.key">
                    <div class="text-body2 text-weight-medium">{{ g.label }}</div>
                    <div class="ah-num">{{ usageData[g.key].sessions }}</div>
                    <div class="ah-num">{{ tok(usageData[g.key].fresh) }}</div>
                    <div class="ah-num text-muted">{{ tok(usageData[g.key].cacheRead) }}</div>
                  </template>
                </div>
                <div class="ah-row column q-gutter-y-xs">
                  <div class="text-caption text-muted">One Brain flow by role (new tokens)</div>
                  <div v-for="(t, r) in usageData.roles" :key="r" class="row no-wrap items-center q-gutter-x-sm">
                    <span class="text-caption" style="width: 110px; flex: none">{{ r }}</span>
                    <div class="col ah-bar"><div :style="{ width: `${Math.max(2, 100 * t.fresh / maxRole)}%` }" /></div>
                    <span class="text-caption ah-num" style="width: 56px; flex: none; text-align: right">{{ tok(t.fresh) }}</span>
                  </div>
                </div>
                <div v-if="usageData.tickets?.length" class="ah-row column q-gutter-y-xs">
                  <div class="text-caption text-muted">Per ticket, cost-weighted tokens (manual vs the flow's builders and checker)</div>
                  <div v-for="t in usageData.tickets.slice(0, 12)" :key="t.ticket" class="ah-tkt">
                    <span class="text-weight-medium">{{ t.ticket }}<q-icon v-if="t.both" name="compare_arrows" size="14px" class="text-primary q-ml-xs"><q-tooltip>Worked both ways</q-tooltip></q-icon></span>
                    <span class="text-caption">{{ t.manual ? `manual ${tok(t.manual.weighted)} · ${t.manual.sessions} session${t.manual.sessions === 1 ? '' : 's'}${t.manual.committed ? ' · committed' : ''}` : 'manual: none' }}</span>
                    <span class="text-caption">{{ t.flow ? `flow ${tok(t.flow.weighted)} · ${t.flow.runs} run${t.flow.runs === 1 ? '' : 's'} · ${t.flow.statuses.join(', ')}` : 'flow: none' }}</span>
                  </div>
                </div>
                <div class="ah-row text-body2">
                  <div><span class="text-weight-medium">Per finished builder task</span> (builder + checker): median {{ tok(usageData.perTask.flowMedianFresh) }} new tokens <span class="text-muted">(n = {{ usageData.perTask.flowDone }})</span></div>
                  <div><span class="text-weight-medium">Per ticket, manual</span>: median {{ tok(usageData.perTask.manualMedianFresh) }} new tokens over {{ usageData.perTask.manualMedianSessions }} session(s) <span class="text-muted">(n = {{ usageData.perTask.manualTickets }})</span></div>
                </div>
                <div class="ah-row text-caption text-muted">New tokens = input + cache writes + output. Cache reads re-use context already sent and cost about a tenth as much. Watchers and the Git, Bitbucket and Google readers poll with plain code and use no tokens. Source: {{ usageData.source }}.</div>
              </template>
            </div>
          </section>
        </div>

        <!-- right: facts -->
        <section v-if="d" class="column no-wrap">
          <div class="ah-section-title">Facts</div>
          <div class="ah-card column no-wrap">
            <div class="row items-center q-gutter-xs q-pa-sm ah-facts-bar">
              <q-btn-toggle v-model="filter" unelevated rounded no-caps dense toggle-color="primary" color="transparent" text-color="grey-7" class="ah-seg" :options="FILTERS" />
              <q-space />
              <span class="text-caption text-muted">{{ filtered.length }} fact{{ filtered.length === 1 ? '' : 's' }}</span>
            </div>
            <div ref="box" class="ah-scrollbox ah-facts-box">
              <div v-if="!filtered.length" class="ah-row text-body2 text-muted">Nothing here.</div>
              <div v-for="f in pageFacts" :key="f.id" class="ah-row row no-wrap items-start q-gutter-x-sm">
                <q-icon :name="ICON[f.status] || 'help_outline'" size="16px" :class="`text-${TONE[f.status] || 'grey'}`" style="margin-top: 3px" />
                <div class="col" style="min-width: 0">
                  <a v-if="f.url" :href="f.url" target="_blank" rel="noopener" class="text-body2 ah-link">{{ f.title }}</a>
                  <div v-else class="text-body2">{{ f.title }}</div>
                  <div v-if="f.detail" class="text-caption text-muted ah-clamp">{{ f.detail }}</div>
                  <div class="text-caption text-muted">{{ f.kind }} · {{ ORIGIN[f.origin] }} · {{ f.status }}{{ f.note && f.note !== 'read from the source' ? `: ${f.note}` : '' }}{{ f.checkedAt ? ` · ${time(f.checkedAt)}` : '' }}</div>
                </div>
              </div>
            </div>
            <div v-if="pages > 1" class="row justify-center q-pa-sm ah-facts-bar">
              <q-pagination v-model="page" :max="pages" :max-pages="5" boundary-numbers direction-links dense size="sm" color="primary" />
            </div>
          </div>

          <div class="ah-section-title q-mt-lg">Helper chats</div>
          <div class="ah-card ah-list ah-scrollbox" style="max-height: 280px">
            <div v-for="c in helpers" :key="c.id" class="ah-row row no-wrap items-center q-gutter-x-sm cursor-pointer" @click="go(`#/chat/${c.id}`)">
              <span class="ah-pill is-small">{{ ROLES[c.kind] }}</span>
              <div class="col ellipsis text-body2">{{ c.title }}</div>
              <span class="text-caption text-muted">{{ ago(c.updatedAt, true) }}</span>
            </div>
            <div v-if="!helpers.length" class="ah-row text-body2 text-muted">None yet.</div>
          </div>
        </section>
      </div>
      <div class="text-caption text-muted q-mt-lg">Spend today: ${{ state.usage.today.toFixed(2) }} (Claude's cost estimate; your Team plan isn't billed per token)</div>
    </template>
  </q-page>
</template>

<script setup>
import { useQuasar } from 'quasar'
import { computed, ref, watch } from 'vue'
import { ROLES, STAGES, ago, api, askReason, go, modelLabel, state } from '../store.js'

const $q = useQuasar()
const fail = e => $q.notify({ type: 'negative', message: e.message })
function stop (t) {
  askReason($q, { title: 'Stop this task?', message: `${t.title}\n\nThe builder stops now. Its worktree stays as it is and nothing was pushed.`, ok: 'Stop', color: 'negative' },
    reason => api(`/api/brain/tasks/${t.id}/drop`, { method: 'POST', body: { reason } }).then(s => { state.brain = s }, fail))
}
const forget = l => api(`/api/brain/lessons/${l.id}`, { method: 'DELETE' }).then(s => { state.brain = s }, fail)

// Lessons: the Brain's own (from your corrections) and the review lessons the learner writes for builders, the checker and QA
const LESSON_FILTERS = [{ value: 'review', label: 'Reviews' }, { value: 'brain', label: 'Brain' }, { value: 'all', label: 'All' }]
const LESSON_ICON = { review: 'rate_review', checker: 'fact_check', qa: 'preview', report: 'flag', user: 'psychology' }
const LESSON_FROM = { review: "From a reviewer's comment", checker: 'From a failed check', qa: 'From a failed preview check', report: 'Reported by the Brain', user: 'From your correction' }
const lessonFilter = ref('review')
const shownLessons = computed(() => (b.value?.lessons || [])
  .filter(l => lessonFilter.value === 'all' || (lessonFilter.value === 'brain' ? l.for.includes('brain') : l.for.some(r => r !== 'brain')))
  .sort((x, y) => (y.seenAt || y.at) - (x.seenAt || x.at)))
const runLine = r => {
  const n = (r.added?.length || 0) + (r.again?.length || 0)
  if (!n) return `Nothing to learn${r.skipped?.length ? ` (${r.skipped.length} point${r.skipped.length === 1 ? '' : 's'} skipped)` : ''}`
  return [r.added?.length && `${r.added.length} new`, r.again?.length && `${r.again.length} came up again`].filter(Boolean).join(', ')
}
// every sign-in Agent Hub depends on, checked by the server
const loginsData = ref(null)
const loginsError = ref('')
const loginsBusy = ref(false)
const loadLogins = (refresh = false) => {
  loginsBusy.value = true
  api(`/api/logins${refresh ? '?refresh=1' : ''}`).then(d => { loginsData.value = d; loginsError.value = '' }, e => { loginsError.value = `Could not check: ${e.message}` }).finally(() => { loginsBusy.value = false })
}
loadLogins()

// real token use, read by the server from Claude Code's session logs
const USAGE_GROUPS = [{ key: 'flow', label: 'One Brain flow' }, { key: 'manual', label: 'Manual sessions' }, { key: 'building', label: 'Building Agent Hub' }]
const usageDays = ref(14)
const usageData = ref(null)
const usageError = ref('')
const tok = n => n >= 1e6 ? `${(n / 1e6).toFixed(n >= 1e7 ? 0 : 1)}M` : n >= 1e3 ? `${Math.round(n / 1e3)}K` : String(n || 0)
const maxRole = computed(() => Math.max(1, ...Object.values(usageData.value?.roles || {}).map(t => t.fresh)))
const loadUsage = () => {
  usageData.value = null
  usageError.value = ''
  api(`/api/usage/report?days=${usageDays.value}`).then(d => { usageData.value = d }, e => { usageError.value = `Could not read the logs: ${e.message}` })
}
watch(usageDays, loadUsage)
loadUsage()

const backfilling = ref(false)
function learnPast () {
  $q.dialog({
    title: 'Learn from past reviews?',
    message: 'The learner reads the reviewer comments on your PRs from the last 30 days (up to 8 PRs, one at a time) and writes what should have caught each mistake. Builders and the checker follow those lessons. It only reads; nothing is posted.',
    cancel: { flat: true, noCaps: true, label: 'Cancel' },
    ok: { unelevated: true, noCaps: true, label: 'Start' }
  }).onOk(() => {
    backfilling.value = true
    api('/api/brain/learn', { method: 'POST', body: { days: 30, maxPrs: 8 } })
      .then(s => { state.brain = s; $q.notify({ message: s.queued ? `Queued the reviews of ${s.queued} PR${s.queued === 1 ? '' : 's'}` : 'No new reviewer comments to learn from' }) }, fail)
      .finally(() => { backfilling.value = false })
  })
}

const PER_PAGE = 10
const b = computed(() => state.brain)
const d = computed(() => b.value?.day)
const READERS = computed(() => [
  { key: 'git', label: 'Git', what: 'unpushed or uncommitted work', model: 'code' },
  { key: 'bitbucket', label: 'Bitbucket', what: 'your PRs, comments, pipelines, reviews asked of you', model: 'code' },
  { key: 'notebook', label: 'Yesterday', what: 'leftovers from the last day', model: 'code' },
  { key: 'jira', label: 'Atlassian', what: 'your Jira tickets and changes', model: modelLabel(b.value?.models.reader) },
  { key: 'google', label: 'Google', what: 'Chat DMs and @mentions, meetings', model: 'code' }
]).value
const led = k => { const r = b.value.readers[k]; return !r ? '' : !r.ok ? 'is-bad' : r.missing?.length ? 'is-warn' : 'is-ok' }
function readerLine (k) {
  const r = b.value.readers[k]
  if (!r) return 'Not run yet'
  if (!r.ok) return `Failed ${ago(r.at)}: ${r.error}`
  return `${r.count} fact${r.count === 1 ? '' : 's'} · ${ago(r.at)}${r.missing?.length ? ` · not connected: ${r.missing.join(', ')} (sign in again with node mcp/gchat.js auth)` : ''}`
}
const TASK = {
  proposed: { label: 'In the plan', cls: 'is-warn' }, 'proposed-later': { label: 'In the plan', cls: 'is-warn' }, approved: { label: 'Queued', cls: 'is-info' }, started: { label: 'Task chat', cls: 'is-live' },
  running: { label: 'Building', cls: 'is-info' }, checking: { label: 'Checking', cls: 'is-info' }, done: { label: 'Done', cls: 'is-live' },
  failed: { label: 'Failed', cls: 'is-error' }, question: { label: 'Question', cls: 'is-warn' }, blocked: { label: 'Blocked', cls: 'is-error' },
  dropped: { label: 'Dropped', cls: '' }, superseded: { label: 'Replaced', cls: '' }
}
const tasks = computed(() => [...(d.value?.tasks || [])].reverse())
const ICON = { verified: 'verified', stale: 'update', wrong: 'cancel', unverified: 'help_outline', pending: 'hourglass_empty' }
const TONE = { verified: 'positive', stale: 'warning', wrong: 'negative', unverified: 'warning' }
const ORIGIN = { code: 'read from source', agent: 'reader agent', notebook: "yesterday's notebook" }
const FILTERS = [{ value: 'all', label: 'All' }, { value: 'verified', label: 'Verified' }, { value: 'doubt', label: 'Not verified' }]
const filter = ref('all')
const page = ref(1)
const box = ref(null)
const filtered = computed(() => (d.value?.facts || []).filter(f => filter.value === 'all' || (filter.value === 'verified' ? f.status === 'verified' : f.status !== 'verified')))
const pages = computed(() => Math.max(1, Math.ceil(filtered.value.length / PER_PAGE)))
const pageFacts = computed(() => filtered.value.slice((page.value - 1) * PER_PAGE, page.value * PER_PAGE))
watch(filter, () => { page.value = 1 })
watch(pages, n => { if (page.value > n) page.value = n })
watch(page, () => { if (box.value) box.value.scrollTop = 0 })
const helpers = computed(() => state.chats.filter(c => ROLES[c.kind] && c.meta?.dayId === d.value?.id).sort((a, c) => c.updatedAt - a.updatedAt))
const time = ts => new Date(ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
</script>

<style scoped>
.ah-team-grid { display: grid; grid-template-columns: minmax(0, 1fr); gap: 24px; align-items: start; }
@media (min-width: 1100px) { .ah-team-grid { grid-template-columns: minmax(0, 1fr) minmax(0, 1.1fr); } }
.ah-list { padding: 4px; }
.ah-row { padding: 9px 10px; border-radius: 10px; }
.ah-list > .ah-row:hover, .ah-facts-box > .ah-row:hover { background: var(--ah-surface); }
.ah-k { display: inline-block; width: 84px; color: var(--ah-muted); font-size: 12px; font-weight: 600; text-transform: uppercase; letter-spacing: 0.04em; }
.ah-led { flex: none; width: 9px; height: 9px; border-radius: 50%; margin-top: 6px; background: var(--ah-border); }
.ah-led.is-ok { background: var(--q-positive); }
.ah-led.is-warn { background: var(--q-warning); }
.ah-led.is-bad { background: var(--q-negative); }
.ah-chip { flex: none; font-size: 11px; font-weight: 500; color: var(--ah-muted); background: var(--ah-surface); border-radius: 999px; padding: 1px 8px; white-space: nowrap; text-transform: none; letter-spacing: 0; vertical-align: 1px; }
.ah-stats { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 8px; }
.ah-stat { padding: 12px; text-align: center; }
.ah-stat-n { font-size: 22px; font-weight: 700; font-variant-numeric: tabular-nums; line-height: 1.1; }
.ah-stat-l { font-size: 12px; color: var(--ah-muted); }
.ah-facts-bar { border-bottom: 1px solid var(--ah-border); }
.ah-seg :deep(.q-btn) { padding: 4px 14px; font-size: 13px; font-weight: 500; }
.ah-facts-bar:last-child { border-bottom: 0; border-top: 1px solid var(--ah-border); }
.ah-facts-box { max-height: min(62vh, 560px); padding: 4px; }
.ah-usage-grid { display: grid; grid-template-columns: minmax(0, 1.4fr) repeat(3, minmax(0, 1fr)); gap: 6px 10px; align-items: baseline; }
.ah-k2 { font-size: 11px; font-weight: 600; text-transform: uppercase; letter-spacing: 0.04em; color: var(--ah-muted); text-align: right; }
.ah-num { font-variant-numeric: tabular-nums; text-align: right; }
.ah-tkt { display: grid; grid-template-columns: 90px minmax(0, 1fr) minmax(0, 1fr); gap: 8px; align-items: baseline; }
@media (max-width: 520px) { .ah-tkt { grid-template-columns: minmax(0, 1fr); gap: 0; } }
.ah-bar { height: 8px; border-radius: 4px; background: var(--ah-surface); overflow: hidden; }
.ah-bar > div { height: 100%; border-radius: 4px; background: var(--q-primary); }
.ah-clamp { display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; overflow-wrap: anywhere; }
.ah-link { color: inherit; text-decoration: none; overflow-wrap: anywhere; }
.ah-link:hover { text-decoration: underline; color: var(--ah-link); }
@media (max-width: 480px) { .ah-stats { grid-template-columns: repeat(2, minmax(0, 1fr)); } }
</style>
