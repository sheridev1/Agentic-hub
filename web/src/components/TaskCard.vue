<template>
  <component :is="side ? 'aside' : 'div'" class="ah-toolbar ah-task" :class="{ 'is-side': side }" :aria-label="side ? 'Task details' : undefined">
    <div class="ah-task-head row items-center no-wrap q-gutter-x-sm">
      <span class="ah-pill is-small" :class="t.working && !t.stopAsk ? 'is-live' : pill.cls">{{ t.working && !t.stopAsk ? (t.phaseLabel || 'Working') : pill.label }}<template v-if="t.working && t.phaseAt"> · {{ mins(t.phaseAt) }}</template></span>
      <div class="col ellipsis text-body2" :class="isAsk ? 'text-weight-medium' : 'text-muted'" style="min-width: 0">{{ isAsk ? headline : checks }}</div>
      <span v-if="t.costUsd" class="text-caption text-muted">${{ t.costUsd.toFixed(2) }}</span>
      <a v-if="t.prUrl" :href="t.prUrl" target="_blank" class="text-caption">PR #{{ t.pr }}</a>
      <q-btn v-if="stoppable(t)" outline dense no-caps size="sm" color="negative" icon="stop" label="Stop" class="q-px-sm" :loading="busy === 'stop'" @click="act('stop', 'stop')" />
      <q-btn v-else-if="t.held && t.status === 'question'" outline dense no-caps size="sm" color="primary" icon="play_arrow" label="Start again" class="q-px-sm" :loading="busy === 'start'" @click="act('start', 'start')" />
      <q-btn v-if="!side" flat round dense size="sm" :icon="open ? 'expand_less' : 'expand_more'" :aria-label="open ? 'Hide details' : 'Show details'" @click="open = !open" />
    </div>
    <div v-if="isAsk && (open || side)" class="text-caption text-muted q-mt-xs" style="overflow-wrap: anywhere">{{ checks }}</div>
    <div v-if="next" class="ah-next"><q-icon name="lightbulb" size="18px" /><span>{{ next }}</span></div>
    <div v-if="t.note && ['queued', 'offered'].includes(t.status)" class="text-caption q-mt-xs">{{ t.note }}</div>
    <div v-if="t.prState" class="text-caption q-mt-xs text-positive">PR {{ t.prState.toLowerCase() }}<template v-if="t.worktreeRemoved"> · worktree removed</template></div>
    <div v-if="t.merge" class="row items-center no-wrap q-gutter-x-sm q-mt-xs text-caption">
      <span class="ah-pill is-small" :class="t.merge.ready ? 'is-live' : ''" style="flex: none">{{ t.merge.ready ? 'Ready to merge' : 'Not ready to merge' }}</span>
      <span class="col text-muted" style="min-width: 0; overflow-wrap: anywhere">{{ t.merge.ready ? `Approved by ${t.merge.approvals.join(', ')} · pipeline passed · merge it in Bitbucket` : t.merge.missing.join(' · ') }}</span>
    </div>
    <div v-if="t.ticketKey && t.jira" class="row items-center no-wrap q-gutter-x-sm q-mt-xs text-caption">
      <a :href="jiraInfo?.url || '#'" target="_blank" style="flex: none">{{ t.ticketKey }}</a>
      <span class="col ellipsis" :class="jiraErr ? 'text-negative' : 'text-muted'" style="min-width: 0">{{ jiraInfo ? `Jira: ${jiraInfo.status}` : jiraErr || 'Jira: loading…' }}</span>
      <q-btn v-if="jiraInfo?.suggested" unelevated rounded dense no-caps size="sm" color="primary" class="q-px-sm" style="flex: none" :label="`Move to ${jiraInfo.suggested.to}`" :loading="busy === 'jira'" :disable="!!busy" @click="moveJira(jiraInfo.suggested)" />
      <q-btn v-if="jiraInfo?.moves?.length || jiraErr" flat round dense size="sm" :icon="jiraErr ? 'refresh' : 'more_horiz'" class="ah-ghost" style="flex: none" :aria-label="jiraErr ? 'Reload Jira status' : 'Other Jira moves'" @click="jiraErr && loadJira()">
        <q-menu v-if="!jiraErr" auto-close>
          <q-list dense style="min-width: 240px">
            <q-item-label header>Move {{ t.ticketKey }} to…</q-item-label>
            <q-item v-for="m in jiraInfo.moves" :key="m.id" clickable :disable="!!busy" @click="moveJira(m)">
              <q-item-section>{{ m.to }}</q-item-section>
              <q-item-section v-if="m.name !== m.to" side class="text-caption">{{ m.name }}</q-item-section>
            </q-item>
          </q-list>
        </q-menu>
      </q-btn>
    </div>

    <div v-if="open" class="q-mt-sm column no-wrap q-gutter-y-sm ah-scrollbox" style="max-height: 46vh">
      <template v-if="isAsk">
        <!-- what they ask for (a Jira mention): question, issue, feature or other, in one line -->
        <div v-if="r?.asks" class="row items-center no-wrap q-gutter-x-sm">
          <span class="ah-pill is-small is-info" style="flex: none"><q-icon :name="ASK_KIND[r.asks]?.icon || 'chat_bubble_outline'" size="14px" />{{ ASK_KIND[r.asks]?.label || r.asks }}</span>
          <div class="col text-body2 text-weight-medium" style="min-width: 0; overflow-wrap: anywhere">{{ r.request }}</div>
        </div>
        <div v-if="r?.size" class="row items-center q-gutter-x-xs">
          <span class="ah-pill is-small"><q-icon name="straighten" size="14px" />{{ { small: 'Small fix', medium: 'Medium fix', large: 'Large fix' }[r.size] }}</span>
          <span class="ah-pill is-small" :class="r.clear ? 'is-live' : 'is-warn'"><q-icon :name="r.clear ? 'check' : 'help_outline'" size="14px" />{{ r.clear ? 'Clear' : 'Has open questions' }}</span>
        </div>
        <div class="ah-draft text-body2" style="white-space: pre-wrap; overflow-wrap: anywhere">{{ t.ask.text }}</div>
        <div class="text-caption text-muted">{{ askWhere }}<template v-if="t.ask.url"> · <a :href="t.ask.url" target="_blank">open in {{ t.ask.jira ? 'Jira' : 'Google Chat' }}</a></template></div>
        <div v-if="r?.answer" class="text-body2" style="white-space: pre-wrap; overflow-wrap: anywhere"><b>What we found:</b> {{ r.answer }}</div>
        <div v-if="r?.needsBuilder" class="ah-alert is-warn">Needs more work: {{ r.builderWhy }}</div>
        <div v-if="t.ask.replySent || (r?.reply && (t.ask.space || t.ask.jira))" class="column q-gutter-y-xs">
          <div class="text-caption text-weight-medium">{{ t.ask.replySentAt ? `Sent to ${t.ask.from}` : `Reply to ${t.ask.from}${t.ask.jira ? ` on ${t.ask.jira.key}` : ''} (not sent)` }}<template v-if="t.ask.replyUrl"> · <a :href="t.ask.replyUrl" target="_blank">open</a></template></div>
          <div class="ah-draft text-body2" style="white-space: pre-wrap">{{ t.ask.replySent || r.reply }}</div>
        </div>
      </template>
      <div v-if="t.brief" class="text-caption" style="white-space: pre-wrap"><b>{{ t.briefFrom === 'ask' ? 'Background:' : 'Note from the planner:' }}</b> {{ t.brief }}</div>
      <div v-if="r?.summary" class="text-body2">{{ r.summary }}</div>
      <div v-if="r?.question && t.status === 'question'" class="ah-alert is-warn" style="white-space: pre-wrap">{{ r.question }}</div>
      <div v-if="t.error" class="ah-alert is-error">{{ t.error }}</div>

      <div v-if="r?.points?.length" class="column q-gutter-y-xs">
        <div v-for="(p, i) in r.points" :key="i" class="column">
          <div class="row no-wrap q-gutter-x-sm items-start">
            <span class="ah-pill is-small" :class="VERDICT[p.verdict]?.cls" style="flex: none">{{ VERDICT[p.verdict]?.label || p.verdict }}</span>
            <div class="col text-body2" style="min-width: 0; overflow-wrap: anywhere"><b>{{ p.point }}</b> <span class="text-muted">· {{ p.note }}</span></div>
          </div>
          <div v-if="p.verdict === 'your-call' && !t.working" class="row q-gutter-xs q-mt-xs q-pl-md">
            <q-btn v-for="(o, j) in p.options || []" :key="j" outline rounded dense no-caps size="sm" color="primary" class="q-px-sm" :label="o" :disable="!!busy" @click="answer(p, o)" />
            <q-btn flat dense no-caps size="sm" class="ah-ghost" icon="edit" label="Answer…" :disable="!!busy" @click="answer(p)" />
          </div>
        </div>
      </div>

      <div v-if="r?.files?.length" class="text-caption" style="overflow-wrap: anywhere">
        <b>Files to commit:</b> {{ r.files.join(', ') }}
        <div v-if="r.unlisted?.length" class="text-warning">Also changed, not committed: {{ r.unlisted.join(', ') }}</div>
      </div>
      <div v-if="r?.commitMessage" class="text-caption ah-mono">{{ r.commitMessage }}</div>

      <div v-if="replies.length" class="column q-gutter-y-xs">
        <div class="text-caption text-weight-medium">Reply drafts</div>
        <div v-for="x in replies" :key="x.id" class="column">
          <q-input v-if="editing && !x.postedAt" v-model="edits[x.id]" type="textarea" autogrow outlined dense :input-style="{ maxHeight: '30vh' }" />
          <div v-else class="ah-draft text-body2">{{ x.sent || x.text }}</div>
          <div class="text-caption text-muted">{{ x.commentId ? `Reply to comment ${x.commentId}` : 'General comment on the PR' }}<template v-if="x.postedAt"> · posted <a v-if="x.url" :href="x.url" target="_blank">open</a></template></div>
        </div>
      </div>

      <details class="ah-more">
        <summary>Details and activity</summary>
        <div class="column no-wrap q-gutter-y-md">
        <div v-if="!isAsk && t.branch" class="text-caption"><b>Branch:</b> <span class="ah-mono">{{ t.branch }}</span></div>
      <div v-if="r?.review || r?.qa" class="text-caption column q-gutter-y-xs">
        <div v-if="r.review"><b>Code review:</b> {{ r.review.summary }}</div>
        <div v-if="r.qa"><b>Testing:</b> {{ r.qa.summary }}</div>
      </div>

      <!-- how the work went: this task's numbers, each next to the typical builder task of the last 7 days -->
      <div v-if="!isAsk" class="column no-wrap q-gutter-y-xs" style="min-width: 0">
        <div class="row items-center no-wrap q-gutter-x-xs">
          <div class="text-caption text-weight-medium" style="flex: none">Scorecard</div>
          <div class="col ellipsis text-caption text-muted" style="min-width: 0">{{ sc ? `typical: the median of ${sc.typical.tasks} task${sc.typical.tasks === 1 ? '' : 's'} in the last ${sc.typical.days} days` : '' }}</div>
          <q-btn flat round dense size="xs" icon="refresh" class="ah-ghost" :loading="scLoading" aria-label="Reload the scorecard" @click="loadScore" />
        </div>
        <!-- the score, 0 to 100, with this week's average; Why lists each part's points -->
        <div v-if="sc?.score" class="row items-center no-wrap q-gutter-x-sm">
          <div class="ah-score-num" :class="`is-${sc.score.grade.toLowerCase()}`" :aria-label="`Score ${sc.score.score} out of 100, ${sc.score.grade}`">{{ sc.score.score }}</div>
          <div class="col" style="min-width: 0">
            <div class="text-body2 text-weight-medium">{{ sc.score.grade }} <span class="text-caption text-muted">· score out of 100</span></div>
            <div class="text-caption text-muted ellipsis">{{ weekLine }}</div>
          </div>
          <q-btn flat dense no-caps size="sm" class="ah-ghost" :icon="showParts ? 'expand_less' : 'expand_more'" :label="showParts ? 'Hide' : 'Why'" @click="showParts = !showParts" />
        </div>
        <div v-if="sc?.score && showParts" class="column no-wrap q-gutter-y-xs">
          <div v-for="x in sc.score.parts" :key="x.key" class="row items-center no-wrap q-gutter-x-sm text-caption">
            <div class="ah-part-bar" aria-hidden="true"><i :style="{ width: `${(x.got / x.max) * 100}%` }" /></div>
            <div class="col" style="min-width: 0"><b>{{ x.label }}</b> <span class="text-muted">· {{ x.why }}</span></div>
            <div class="text-muted" style="flex: none; font-variant-numeric: tabular-nums">{{ x.got }} / {{ x.max }}</div>
          </div>
          <div v-if="cutLine" class="text-caption">{{ cutLine }}</div>
          <div class="text-caption text-muted">A part that doesn't apply to this task is left out, and the rest is scaled to 100.</div>
        </div>
        <div v-if="scErr" class="text-caption text-muted">{{ scErr }}</div>
        <q-skeleton v-else-if="!sc" type="rect" height="64px" animation="wave" />
        <div v-else class="ah-score">
          <div v-for="c in cells" :key="c.label" class="ah-score-cell" :tabindex="c.tip ? 0 : undefined">
            <div class="text-caption text-muted ellipsis">{{ c.label }}</div>
            <div class="row items-center no-wrap q-gutter-x-xs">
              <q-icon v-if="c.icon" :name="c.icon" size="14px" :class="c.tone" />
              <span class="text-body2 text-weight-medium ellipsis">{{ c.value }}</span>
            </div>
            <div v-if="c.sub" class="text-caption text-muted ah-clamp-2">{{ c.sub }}</div>
            <q-tooltip v-if="c.tip" max-width="320px">{{ c.tip }}</q-tooltip>
          </div>
        </div>
      </div>

      <div v-if="t.log?.length" class="column">
        <div class="row items-center no-wrap">
          <div class="col text-caption text-weight-medium">Activity</div>
          <q-btn v-if="t.log.length > 6" flat dense no-caps size="sm" class="ah-ghost" :label="allLog ? 'Show the last 6' : `Show all ${t.log.length}`" @click="allLog = !allLog" />
        </div>
        <div class="text-caption text-muted column">
          <div v-for="(l, i) in (allLog ? t.log : t.log.slice(-6))" :key="i">{{ when(l.at) }} · {{ l.text }}</div>
        </div>
      </div>
        </div>
      </details>
    </div>

    <div class="ah-task-acts row q-gutter-sm items-center">
      <q-btn v-if="!isAsk" flat dense no-caps class="ah-ghost" icon="difference" label="Changes" :disable="!!t.worktreeRemoved" @click="emit('diff')" />
      <q-btn v-if="canSendReply" unelevated rounded no-caps color="primary" icon="send" :label="t.ask.triage ? `Comment on ${t.ask.jira.key}` : t.ask.jira ? `Reply on ${t.ask.jira.key}` : 'Send reply'" :loading="busy === 'chat-reply'" :disable="!!busy || !!t.acting" @click="sendReply" />
      <q-btn v-if="isAsk && r?.reply && !t.ask.space && !t.ask.jira" flat dense no-caps class="ah-ghost" icon="content_copy" label="Copy reply" @click="copyReply" />
      <q-btn v-if="canStartBuilder && r?.pr && (r.needsBuilder || r.merge)" unelevated rounded no-caps color="primary" :icon="r.merge ? 'merge' : 'build'" :label="r.merge ? `Merge develop into #${r.pr.id}` : `Work on PR #${r.pr.id}`" :loading="busy === 'builder'" :disable="!!busy" @click="startOnPr" />
      <q-btn v-else-if="canStartBuilder && r?.needsBuilder" unelevated rounded no-caps color="primary" icon="build" :label="r.builderMode === 'investigate' ? 'Look into it further' : 'Start the work'" :loading="busy === 'builder'" :disable="!!busy" @click="startBuilder(r.builderMode || 'build')" />
      <q-btn v-if="steps.length" unelevated rounded no-caps :color="shipColor" icon="rocket_launch" label="Ship" :loading="busy === 'ship'" :disable="t.working" @click="ship" />
      <q-btn v-if="waitingReplies.length && !editing" flat dense no-caps class="ah-ghost" icon="edit" label="Edit replies" @click="startEdit" />
      <q-btn v-else-if="editing" flat dense no-caps class="ah-ghost" label="Done editing" @click="editing = false" />
      <q-btn v-if="t.canTellTeam" unelevated rounded no-caps color="primary" icon="campaign" label="Tell the team" :loading="busy === 'team'" @click="tellTeam" />
      <q-btn v-if="t.kind === 'ticket' && t.mode === 'investigate' && t.status === 'ready'" unelevated rounded no-caps color="primary" icon="build" label="Start fixing" :loading="busy === 'start'" @click="act('start', 'start', { mode: 'build' })" />
      <q-btn v-if="t.status === 'failed'" flat dense no-caps class="ah-ghost" icon="replay" label="Try again" :loading="busy === 'start'" @click="act('start', 'start')" />
      <q-btn v-if="t.prState && !t.worktreeRemoved" flat dense no-caps class="ah-ghost" icon="delete_sweep" label="Remove worktree" :loading="busy === 'rm'" @click="removeWorktree" />
      <q-space />
      <q-btn v-if="canComplete" flat dense no-caps color="positive" icon="task_alt" label="Complete" :loading="busy === 'complete'" :disable="!!busy || !!t.acting" @click="complete" />
      <q-btn flat round dense size="sm" icon="more_horiz" class="ah-ghost ah-more" aria-label="More actions">
        <q-menu auto-close>
          <q-list dense style="min-width: 200px">
            <q-item v-if="canCommit" clickable :disable="t.working" @click="commit"><q-item-section>Commit & push only</q-item-section></q-item>
            <q-item v-if="waitingReplies.length" clickable :disable="t.working" @click="postReplies"><q-item-section>Post replies only</q-item-section></q-item>
            <q-item v-if="t.kind === 'ticket' && t.commits?.length && !t.pr" clickable :disable="t.working" @click="openPr"><q-item-section>Open PR only</q-item-section></q-item>
            <q-item v-if="!isAsk && t.worktree && !t.worktreeRemoved" clickable :disable="t.working || !!busy" @click="bringLocal()"><q-item-section>Bring changes to my checkout</q-item-section></q-item>
            <q-item v-if="canStartBuilder" clickable @click="startBuilder('build')"><q-item-section>Start work to fix it</q-item-section></q-item>
            <q-item v-if="canStartBuilder" clickable @click="startBuilder('investigate')"><q-item-section>Look into it further</q-item-section></q-item>
            <q-item v-if="!['closed', 'running'].includes(t.status) && !t.working" clickable class="text-negative" @click="close"><q-item-section>Close task</q-item-section></q-item>
          </q-list>
        </q-menu>
      </q-btn>
    </div>
    <div v-if="!t.gate.ok && r?.files?.length && !t.gate.done" class="text-caption q-mt-xs" :class="t.gate.force ? 'text-warning' : 'text-muted'">Commit & push: {{ t.gate.why }}</div>
  </component>
</template>

<script setup>
import { useQuasar } from 'quasar'
import { computed, onUnmounted, reactive, ref, watch } from 'vue'
import { api, now, stoppable, taskPill } from '../store.js'

const props = defineProps({ task: { type: Object, required: true }, side: Boolean })
const emit = defineEmits(['diff'])
const $q = useQuasar()
const t = computed(() => props.task)
const r = computed(() => t.value.result)
// beside the conversation it is always open; above it (a narrower screen) it starts folded, so the messages have room
const open = ref(props.side)
const busy = ref('')
const editing = ref(false)
const edits = reactive({})

const VERDICT = {
  fixed: { label: 'Fixed', cls: 'is-live' },
  done: { label: 'Done', cls: 'is-live' },
  'already-fixed': { label: 'Already fixed', cls: '' },
  'not-an-issue': { label: 'Not an issue', cls: 'is-info' },
  'your-call': { label: 'Your call', cls: 'is-warn' },
  finding: { label: 'Finding', cls: 'is-info' },
  'pre-existing': { label: 'Pre-existing', cls: '' }
}
const pill = computed(() => taskPill(t.value))
const isAsk = computed(() => t.value.kind === 'ask')
const ASK_KIND = {
  question: { label: 'Question', icon: 'help_outline' },
  issue: { label: 'Issue', icon: 'bug_report' },
  feature: { label: 'Feature request', icon: 'lightbulb' },
  other: { label: 'Other', icon: 'chat_bubble_outline' }
}
const askWhere = computed(() => {
  const a = t.value.ask || {}
  const at = a.at ? ` · ${new Date(a.at).toLocaleString([], { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })}` : ''
  if (a.triage) return `Unassigned ${(a.jira.type || 'bug').toLowerCase()} · ${a.jira.priority || 'no'} priority · ${a.jira.status}${a.triage.reporter ? ` · reported by ${a.triage.reporter}` : ''}${a.triage.isNew ? ' · new' : ' · from the backlog'}`
  if (a.jira) return `${a.from} · comment on ${a.jira.key} ${a.jira.summary}${a.jira.status ? ` (${a.jira.status})` : ''} · ${a.jira.yours ? 'your ticket' : `assigned to ${a.jira.assignee || 'nobody'}`}${at}`
  return !a.space ? 'You asked it here' : `${a.from} · ${a.dm ? 'direct message' : a.spaceName || 'a space'}${at}`
})
const answered = computed(() => isAsk.value && !!r.value && !t.value.working && t.value.status !== 'running')
const canSendReply = computed(() => answered.value && !!(t.value.ask.space || t.value.ask.jira) && !!r.value.reply && !t.value.ask.replySentAt && t.value.status !== 'queued')
const canStartBuilder = computed(() => answered.value && !t.value.builderTaskId)
const headline = computed(() => isAsk.value
  ? t.value.ask.triage
    ? `Triage · ${t.value.ask.jira.key}`
    : t.value.ask.jira
    ? `${t.value.ask.from} mentioned you on ${t.value.ask.jira.key}`
    : `${t.value.ask.from === 'You' ? 'Your question' : t.value.ask.from}${t.value.ask.space ? ` · ${t.value.ask.dm ? 'DM' : t.value.ask.spaceName || 'Google Chat'}` : ''}`
  : t.value.kind === 'pr-comments'
  ? `${t.value.comments} review comment${t.value.comments === 1 ? '' : 's'} on PR #${t.value.pr}`
  : t.value.kind === 'pr-work' ? `PR #${t.value.pr} · ${t.value.branch}`
    : `${t.value.ticket}${t.value.mode === 'investigate' ? ' · investigate' : ''} · ${t.value.branch || 'branch not made yet'}`)
const replies = computed(() => r.value?.replies || [])
const waitingReplies = computed(() => replies.value.filter(x => !x.postedAt))
const canCommit = computed(() => r.value?.files?.length && !r.value.committed && (t.value.gate.ok || t.value.gate.force))
// what Ship does, in order (the server does the same)
const steps = computed(() => [
  t.value.mergePending && !r.value?.files?.length && `push the merge of develop to ${t.value.branch}`,
  canCommit.value && `commit ${r.value.files.length} file${r.value.files.length === 1 ? '' : 's'} and push to ${t.value.branch}`,
  waitingReplies.value.length && `post ${waitingReplies.value.length === 1 ? 'the reply' : `${waitingReplies.value.length} replies`} on PR #${t.value.pr}`,
  t.value.kind === 'ticket' && !t.value.pr && t.value.mode !== 'investigate' && (t.value.commits?.length || canCommit.value) && `open a PR from ${t.value.branch} into develop`
].filter(Boolean))
const canComplete = computed(() => ['ready', 'question', 'blocked', 'failed'].includes(t.value.status) && !t.value.working)
// what is still waiting, named in the Complete dialog (the server names the same in the task's log)
const leftOver = computed(() => [
  t.value.mergePending && 'the merge of develop not pushed',
  r.value?.files?.length && !r.value.committed && `${r.value.files.length} file${r.value.files.length === 1 ? '' : 's'} not committed`,
  waitingReplies.value.length && `${waitingReplies.value.length === 1 ? 'a reply draft' : `${waitingReplies.value.length} reply drafts`} not posted`,
  t.value.kind === 'ticket' && t.value.mode !== 'investigate' && !t.value.pr && t.value.commits?.length && 'no PR opened',
  canSendReply.value && `the reply to ${t.value.ask.from} not sent`
].filter(Boolean))
const shipColor = computed(() => !canCommit.value || t.value.gate.ok ? 'primary' : 'warning')
const mins = ts => { const m = Math.max(0, Math.round((now.value - ts) / 60e3)); return m < 1 ? 'now' : `${m} min` }
const checks = computed(() => {
  const x = r.value
  if (isAsk.value) {
    if (!x || t.value.status === 'running') return t.value.ask.jira ? 'Reading the ticket to work out what they need. Nothing is sent without you.' : 'Looking into it. Nothing is sent without you.'
    return [x.asks && ASK_KIND[x.asks]?.label, { high: 'Checked', medium: 'Likely right, not fully checked', low: 'Unsure, check before sending' }[x.confidence], x.needsBuilder && 'needs a code change', t.value.builderTaskId && 'work started',
      (t.value.ask.space || t.value.ask.jira) && (t.value.ask.replySentAt ? 'reply sent' : x.reply ? 'reply not sent' : 'no reply drafted')].filter(Boolean).join(' · ')
  }
  if (!x) return t.value.working || t.value.status === 'running' ? 'In progress: making the change, then reviewing and testing it. Nothing is published yet.' : 'No report yet.'
  const parts = []
  if (x.review) parts.push(x.review.ran ? 'Reviewed' : 'Not reviewed')
  parts.push({ passed: 'Tests passed', failed: 'Tests failed', blocked: 'Testing blocked' }[x.qa?.status] || 'Not tested')
  if (x.files?.length) parts.push(`${x.files.length} file${x.files.length === 1 ? '' : 's'}, +${x.size?.added || 0} −${x.size?.removed || 0}`)
  parts.push(x.committed ? 'Saved to the branch' : x.files?.length ? 'Not published yet' : 'No code change')
  if (replies.value.length) parts.push(`${replies.value.length - waitingReplies.value.length} of ${replies.value.length} replies posted`)
  return parts.join(' · ')
})
// the one thing for the user to do now, in plain words
const next = computed(() => {
  const x = t.value
  if (x.stopAsk) return 'Stopping. It finishes the step it is on first.'
  if (x.working || x.status === 'running') return "The assistant is working on this. You don't need to do anything."
  if (x.held && x.status === 'question') return "You stopped this. Press Start again when you're ready."
  if (x.status === 'question') {
    if (x.result?.points?.some(p => p.verdict === 'your-call' && p.options?.length)) return 'It needs your answer. Pick an option or type your reply in the chat.'
    if (x.result?.question || x.result?.points?.length) return 'It needs your answer. Type your reply in the chat.'
    return 'It stopped without a report. Read its last message in the chat, then reply, or write "carry on".'
  }
  if (x.status === 'blocked') return "It can't go on by itself. Read why, then reply in the chat."
  if (x.status === 'failed') return 'Something went wrong. Press Try again, or tell it what to change in the chat.'
  if (canSendReply.value) return 'Read the reply. Send it, or ask for a change in the chat.'
  if (x.status !== 'ready') return ''
  if (steps.value.length) return 'Look over the changes, then press Ship to publish them.'
  return "Read the result. If you're happy with it, press Complete."
})
const time = ts => new Date(ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
// the activity log spans days: older lines carry their date
const when = ts => new Date(ts).toDateString() === new Date().toDateString() ? time(ts) : new Date(ts).toLocaleString([], { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })
const allLog = ref(false)

// ---------- the scorecard (GET /api/tasks/:id/scorecard), loaded when the details are open ----------
const sc = ref(null)
const scErr = ref('')
const scLoading = ref(false)
async function loadScore () {
  if (isAsk.value) return
  scLoading.value = true
  try { sc.value = await api(`/api/tasks/${t.value.id}/scorecard`); scErr.value = '' } catch (e) { scErr.value = 'No numbers for this task yet.' } finally { scLoading.value = false }
}
let scSoon
watch(() => [open.value, t.value.id], ([o], old) => {
  if (old && old[1] !== t.value.id) { sc.value = null; scErr.value = ''; allLog.value = false }
  if (o && !sc.value) loadScore()
}, { immediate: true })
// new activity: fresh numbers, a moment later (one reload for a burst of log lines)
watch(() => t.value.log?.length, () => { if (!open.value) return; clearTimeout(scSoon); scSoon = setTimeout(loadScore, 1500) })
onUnmounted(() => clearTimeout(scSoon))

const showParts = ref(false)
const weekLine = computed(() => {
  const w = sc.value?.week
  if (!w) return ''
  const one = (x, when) => x.avg == null ? `${when}: no scored tasks` : `${when}: ${x.avg} average over ${x.n} task${x.n === 1 ? '' : 's'}`
  return `${one(w.now, `Last ${w.days} days`)} · ${one(w.before, 'the week before')}`
})
const money = n => n == null ? '—' : `$${n.toFixed(2)}`
const plural = (n, one) => `${n} ${one}${n === 1 ? '' : 's'}`
// the score covers the builder's own work, up to the user's first message in this chat (scorecard.js withOwn)
const cutLine = computed(() => {
  const c = sc.value?.score?.scoredTo
  if (!c) return ''
  const did = [c.reviewRounds > 0 && plural(c.reviewRounds, 'code-review round'), c.qaRuns > 0 && plural(c.qaRuns, 'QA run'), c.reports > 0 && plural(c.reports, 'report'), c.cost > 0 && `${c.estimated ? 'about ' : ''}${money(c.cost)}`].filter(Boolean)
  return `Scored up to your first message in this chat (${when(c.at)}). After it the builder followed your lead${did.length ? `: ${did.join(', ')}` : ''}. That part isn't scored.`
})
const dur = m => m == null ? '—' : m < 60 ? `${Math.round(m)} min` : `${Math.floor(m / 60)}h${Math.round(m % 60) ? ` ${Math.round(m % 60)}m` : ''}`
const num = n => n == null ? '—' : String(Math.round(n * 10) / 10)
const times = n => n === 1 ? 'once' : `${n} times`
const QA = {
  passed: { label: 'Passed', icon: 'check_circle', tone: 'text-positive' },
  failed: { label: 'Failed', icon: 'cancel', tone: 'text-negative' },
  blocked: { label: 'Blocked', icon: 'block', tone: 'text-warning' },
  'not-run': { label: 'Not run', icon: 'remove_circle_outline', tone: 'text-muted' },
  unknown: { label: 'Ran', icon: 'help_outline', tone: 'text-muted' }
}
const cells = computed(() => {
  if (!sc.value) return []
  const { metrics: whole, typical: ty, pr } = sc.value
  // the builder's own part when the user wrote in this chat (what the score reads); a = what came after
  const m = whole.own ? { ...whole, ...whole.own } : whole
  const a = whole.after
  const plus = (n, s) => n > 0 ? `+${s} after you wrote` : ''
  const qa = QA[m.qa.status] || QA['not-run']
  const tools = m.tools
  const out = [
    { label: 'Cost', value: `${m.own?.estimated ? '~' : ''}${money(m.cost)}`, sub: [`typical ${money(ty.cost)}`, plus(a?.cost, money(a?.cost))].filter(Boolean).join(' · '), tip: `This chat's cost as the Claude SDK reports it (API prices), against the median task.${m.own ? ` Up to your first message${m.own.estimated ? ', estimated from the session\'s token use' : ''}; ${money(whole.cost)} in all.` : ''}` },
    { label: 'Tool calls', value: String(tools.calls), sub: `typical ${num(ty.toolCalls)}`, tip: tools.top.length ? `Most used: ${tools.top.map(x => `${x.name} ${x.n}`).join(' · ')}` : 'No tool calls in the audit log yet.' },
    { label: 'Guardrails', value: `${tools.blocked} blocked`, icon: tools.blocked ? 'shield' : '', tone: 'text-warning', sub: `${tools.askedYou} needed your OK${tools.youSaidNo ? ` (${tools.youSaidNo} refused)` : ''} · ${tools.onYourBehalf + tools.auto} done for you`, tip: 'Blocked: calls the guard refused (posting, pushing, a write outside the worktree). Your OK: approval prompts you answered. Done for you: Agent Hub\'s own actions for this task, on your tap or by itself (a Jira move).' },
    m.changedCode
      ? { label: 'code-review', value: `${m.reviewRounds} round${m.reviewRounds === 1 ? '' : 's'}`, sub: [`typical ${num(ty.reviewRounds)}`, plus(a?.reviewRounds, a?.reviewRounds), m.reviewer && `by ${/opus/i.test(m.reviewer.model) ? 'Opus' : 'Sonnet'}`].filter(Boolean).join(' · '), tip: m.reviewer ? `Last round reviewed by ${/opus/i.test(m.reviewer.model) ? 'Opus' : 'Sonnet'}: ${m.reviewer.why}. Opus reviews a big change (8+ files or 300+ changed lines) or sensitive files; Sonnet the rest.` : '' }
      : { label: 'code-review', value: 'No code change', sub: '' },
    { label: 'QA', value: qa.label, icon: qa.icon, tone: qa.tone,
      sub: [m.qa.runs ? `${m.qa.runs} QA agent run${m.qa.runs === 1 ? '' : 's'}` : m.qa.status && m.qa.status !== 'not-run' ? 'as the builder reported' : '', plus(a?.qaRuns, a?.qaRuns),
        ty.qaPassed.of ? `typical: passed in ${ty.qaPassed.n} of ${ty.qaPassed.of}` : 'no QA runs this week to compare'].filter(Boolean).join(' · ') },
    { label: 'Asked you', value: m.asked ? times(m.asked) : 'Never', sub: [`typical: ${ty.asked.n} of ${ty.asked.of} tasks asked`, a?.reports > 0 && `then ${plural(a.reports, 'report')} to you`].filter(Boolean).join(' · '), tip: m.blocked ? `It also reported blocked ${times(m.blocked)}.` : '' },
    { label: 'Took long', value: m.tookLong.length ? `${m.tookLong.length} sign${m.tookLong.length === 1 ? '' : 's'}` : 'No', icon: m.tookLong.length ? 'hourglass_bottom' : '', tone: 'text-warning',
      sub: [`typical: ${ty.tookLong.n} of ${ty.tookLong.of}`, m.limitPauses && `${m.limitPauses} usage-limit pause${m.limitPauses === 1 ? '' : 's'}`, m.restarts && `${m.restarts} restart${m.restarts === 1 ? '' : 's'}`].filter(Boolean).join(' · '),
      tip: m.tookLong.join(' · ') },
    { label: 'Start to first commit', value: m.commits ? dur(m.minutesToCommit) : m.byHand ? 'You committed' : 'No commit', sub: `typical ${dur(ty.minutesToCommit)}`, tip: m.byHand ? `${m.byHand} commit${m.byHand === 1 ? '' : 's'} made by hand, outside Agent Hub: not counted as the agent's.` : '' },
    m.changedCode && { label: 'Review lessons', value: m.lessonsCaught?.length ? `${m.lessonsCaught.length} repeat${m.lessonsCaught.length === 1 ? '' : 's'} caught` : 'None repeated', icon: m.lessonsCaught?.length ? 'school' : '', tone: 'text-positive', sub: m.lessonsCaught?.length ? m.lessonsCaught.join(', ') : 'the diff was checked against them', tip: 'A lesson is a mistake a reviewer caught on an earlier PR. A repeat caught here was stopped before your reviewers saw it.' },
    { label: 'Commit gate', value: m.pastGate.length ? `Overridden ${times(m.pastGate.length)}` : m.commits ? 'Kept' : '—', icon: m.pastGate.length ? 'warning' : '', tone: 'text-warning', sub: m.pastGate.length ? 'committed before code-review or QA passed' : '', tip: m.pastGate.join(' · ') }
  ]
  if (whole.own) out.push({ label: 'You in the chat', value: plural(a.messages, 'message'), sub: `from ${when(whole.own.at)} · not scored`, tip: 'The score covers the builder\'s own work: up to your first message in this chat, or the end of the turn you wrote in. After it the builder followed your lead, so those rounds, reports and cost are yours, not its.' })
  const kept = out.filter(Boolean) // a cell that doesn't apply is left out
  out.length = 0
  out.push(...kept)
  if (pr) {
    out.push(pr.error
      ? { label: `Reviewers on PR #${pr.pr}`, value: '—', sub: pr.error }
      : { label: `Reviewers on PR #${pr.pr}`, value: `${pr.asks} change request${pr.asks === 1 ? '' : 's'}`,
        sub: [pr.asksAfterPush != null && `${pr.asksAfterPush} after Agent Hub's push`, pr.okToMerge.length && `OK to merge from ${pr.okToMerge.join(', ')}`].filter(Boolean).join(' · ') || `${pr.comments} comment${pr.comments === 1 ? '' : 's'}`,
        tip: `Comments by ${pr.reviewers.join(', ') || 'nobody yet'} that ask for a change, read from Bitbucket. After the push: asked after Agent Hub's first commit, so a fix that did not satisfy them.` })
  }
  const cm = m.jira.comments || []
  if (m.jira.moves.length || m.jira.logged.length || cm.length) {
    const said = cm.length && `${cm.length} comment${cm.length === 1 ? '' : 's'}`
    out.push({ label: 'Jira', value: m.jira.moves.length ? `Moved to ${m.jira.moves.at(-1).to}` : m.jira.logged.length ? `Logged ${m.jira.logged.join(' + ')}` : `${said} posted`,
      sub: [m.jira.moves.length > 1 && `via ${m.jira.moves.slice(0, -1).map(x => x.to).join(', ')}`, m.jira.moves.length && m.jira.logged.length && `logged ${m.jira.logged.join(' + ')}`, (m.jira.moves.length || m.jira.logged.length) && said].filter(Boolean).join(' · '),
      tip: [m.jira.moves.map(x => `${x.to}${x.auto ? ' (automatic)' : ' (your tap)'}`).join(' → '),
        ...cm.map((c, i) => `Comment ${i + 1}${c.mentions.length ? `, mentioning ${c.mentions.join(', ')}` : ''}: ${c.url}`)].filter(Boolean).join('\n') })
  }
  return out
})
const fail = e => $q.notify({ type: 'negative', message: e.message, timeout: 8000 })
const done = m => m && $q.notify({ type: 'positive', message: m })

async function act (what, path, body = {}) {
  busy.value = what
  try {
    const out = await api(`/api/tasks/${t.value.id}/${path}`, { method: 'POST', body })
    done(out?.message)
  } catch (e) { fail(e) } finally { busy.value = '' }
}

// a "your call" point answered with a tap (or typed): it goes to the builder as a message in this chat
function answer (p, option) {
  const say = text => {
    busy.value = 'answer'
    api(`/api/chats/${t.value.chatId}/messages`, { method: 'POST', body: { text: `On "${p.point}": ${text}` } }).catch(fail).finally(() => { busy.value = '' })
  }
  if (option) return say(option)
  $q.dialog({ title: p.point, message: p.note, prompt: { model: '', type: 'textarea', outlined: true, dense: true }, cancel: { flat: true, noCaps: true }, ok: { unelevated: true, noCaps: true, color: 'primary', label: 'Send to the builder' } })
    .onOk(text => { if (String(text || '').trim()) say(String(text).trim()) })
}

function ship () {
  const g = t.value.gate
  const warn = canCommit.value && !g.ok
  $q.dialog({
    title: 'Ship',
    message: `${warn ? `Not checked: ${g.why}.\n\n` : ''}In order:\n${steps.value.map((s, i) => `${i + 1}. ${s}`).join('\n')}\n\nNew commits on the branch are merged in first; it never force-pushes. It stops at the first step that fails.`,
    style: 'white-space: pre-wrap',
    cancel: { flat: true, noCaps: true },
    ok: { unelevated: true, noCaps: true, color: warn ? 'warning' : 'primary', label: warn ? 'Ship anyway' : 'Ship' }
  }).onOk(() => act('ship', 'ship', { force: warn }))
}

function commit () {
  const g = t.value.gate
  $q.dialog({
    title: 'Commit & push',
    message: `${g.ok ? '' : `Not checked: ${g.why}.\n\n`}Commits ${r.value.files.length} file${r.value.files.length === 1 ? '' : 's'} with this message and pushes to ${t.value.branch}. New commits on that branch are merged in first; it never force-pushes.`,
    style: 'white-space: pre-wrap',
    prompt: { model: r.value.commitMessage || '', type: 'text', outlined: true, dense: true },
    cancel: { flat: true, noCaps: true },
    ok: { unelevated: true, noCaps: true, color: g.ok ? 'primary' : 'warning', label: g.ok ? 'Commit & push' : 'Commit & push anyway' }
  }).onOk(message => act('commit', 'commit', { message: String(message || '').trim(), force: !g.ok }))
}

function startEdit () {
  for (const x of waitingReplies.value) edits[x.id] = x.text
  editing.value = true
}

function postReplies () {
  const list = waitingReplies.value.map(x => ({ id: x.id, text: editing.value ? edits[x.id] ?? x.text : x.text }))
  const sha = r.value.committed
  $q.dialog({
    title: `Post ${list.length === 1 ? 'reply' : `${list.length} replies`} on PR #${t.value.pr}`,
    message: list.map(x => x.text.replaceAll('{commit}', sha || '{commit}')).join('\n\n———\n\n'),
    style: 'white-space: pre-wrap',
    cancel: { flat: true, noCaps: true },
    ok: { unelevated: true, noCaps: true, color: 'primary', label: 'Post' }
  }).onOk(async () => {
    await act('reply', 'reply', { replies: list })
    editing.value = false
  })
}

function openPr () {
  $q.dialog({
    title: 'Open PR into develop',
    message: `From ${t.value.branch}, with the team's default reviewers.`,
    prompt: { model: r.value?.prTitle || t.value.commits?.at(-1)?.message || '', type: 'text', outlined: true, dense: true },
    cancel: { flat: true, noCaps: true },
    ok: { unelevated: true, noCaps: true, color: 'primary', label: 'Open PR' }
  }).onOk(title => act('pr', 'pr', { title: String(title || '').trim() }))
}

function tellTeam () {
  $q.dialog({
    title: 'Tell the team',
    message: 'Posted to the team\'s Google Chat space:',
    prompt: { model: `📦 New PR for review\n\n${t.value.prTitle || t.value.title}\n${t.value.prUrl}`, type: 'textarea', outlined: true, dense: true },
    cancel: { flat: true, noCaps: true },
    ok: { unelevated: true, noCaps: true, color: 'primary', label: 'Post' }
  }).onOk(text => act('team', 'team', { text: String(text || '').trim() }))
}

// the task's branch and uncommitted changes into the user's own checkout, done by Agent Hub in code; with uncommitted
// work of theirs it asks before putting it aside (git stash)
async function bringLocal (stash = false) {
  busy.value = 'local'
  try {
    const out = await api(`/api/tasks/${t.value.id}/local`, { method: 'POST', body: { stash } })
    $q.dialog({ title: 'In your checkout', message: out.message, style: 'white-space: pre-wrap', ok: { flat: true, noCaps: true, label: 'OK' } })
  } catch (e) {
    if (!stash && /uncommitted changes, so nothing was changed/.test(e.message)) {
      $q.dialog({ title: 'Your checkout has uncommitted changes', message: `${e.message.split('. Commit them')[0]}.\n\nPut them aside with git stash first? git stash pop brings them back.`, style: 'white-space: pre-wrap', cancel: { flat: true, noCaps: true }, ok: { unelevated: true, noCaps: true, color: 'primary', label: 'Stash mine and bring' } })
        .onOk(() => bringLocal(true))
    } else fail(e)
  } finally { busy.value = '' }
}

// the answer agent's reply, edited if need be, sent to whoever asked: only from this tap
function sendReply () {
  const a = t.value.ask
  $q.dialog({
    title: a.triage ? `Comment on ${a.jira.key}` : `Send to ${a.from}`,
    message: a.triage
      ? `As a comment on ${a.jira.key} in Jira, as you. Edit it first if you like.`
      : a.jira
      ? `As a comment on ${a.jira.key} in Jira, as you, mentioning ${a.from} so Jira notifies them. Edit it first if you like.`
      : `In Google Chat, ${a.dm ? 'in your direct messages' : `in its thread in ${a.spaceName || 'the space'}`}, as you. Edit it first if you like.`,
    prompt: { model: r.value.reply, type: 'textarea', outlined: true, dense: true, autogrow: true },
    cancel: { flat: true, noCaps: true },
    ok: { unelevated: true, noCaps: true, color: 'primary', label: 'Send' }
  }).onOk(text => { if (String(text || '').trim()) act('chat-reply', 'chat-reply', { text: String(text).trim() }) })
}

function copyReply () {
  navigator.clipboard.writeText(r.value.reply).then(() => done('Reply copied'), fail)
}

// a builder takes over with what the answer agent found; its commits and PR go under a ticket
function startBuilder (mode) {
  $q.dialog({
    title: mode === 'investigate' ? 'Look into it further' : 'Start work to fix it',
    message: `It gets the question and everything the answer agent found, in its own chat and worktree (Opus, with code-review and QA${mode === 'investigate' ? ', no code change' : ''}). Which Jira ticket is the work for?`,
    prompt: { model: r.value?.ticket || '', type: 'text', outlined: true, dense: true, placeholder: 'FM-1234' },
    cancel: { flat: true, noCaps: true },
    ok: { unelevated: true, noCaps: true, color: 'primary', label: 'Start builder' }
  }).onOk(ticket => act('builder', 'builder', { ticket: String(ticket || '').trim(), mode }))
}

// a question about one of the user's open PRs: the work goes on that PR's own branch, in its chat and worktree
function startOnPr () {
  const p = r.value.pr
  $q.dialog({
    title: r.value.merge ? `Merge develop into PR #${p.id}?` : `Work on PR #${p.id}?`,
    message: r.value.merge
      ? `Agent Hub merges develop into ${p.branch} in the PR's own worktree. No conflicts: the merge waits for your Ship. Conflicts: a builder resolves them, runs code-review and QA, and the merge commit waits for your Ship. Nothing is pushed before that.`
      : `A builder works on ${p.branch}, in PR #${p.id}'s own chat and worktree, starting from what the answer agent found. Nothing is committed or pushed before your Ship.`,
    cancel: { flat: true, noCaps: true },
    ok: { unelevated: true, noCaps: true, color: 'primary', label: r.value.merge ? 'Merge develop' : 'Start builder' }
  }).onOk(() => act('builder', 'builder', { pr: p.id }))
}

function removeWorktree () {
  $q.dialog({
    title: 'Remove the worktree?',
    message: 'Its folder is deleted; the chat stays readable. Refused if anything uncommitted would be lost.',
    cancel: { flat: true, noCaps: true },
    ok: { flat: true, noCaps: true, color: 'negative', label: 'Remove' }
  }).onOk(() => act('rm', 'remove-worktree'))
}

// the ticket's Jira status and moves, read when the card opens and again when the PR or the task's state changes
const jiraInfo = ref(null)
const jiraErr = ref('')
function loadJira () {
  if (!t.value.ticketKey || !t.value.jira) return
  jiraErr.value = ''
  api(`/api/tasks/${t.value.id}/jira`).then(x => { jiraInfo.value = x }).catch(e => { jiraInfo.value = null; jiraErr.value = `Jira: ${e.message}` })
}
watch(() => [t.value.id, t.value.pr, t.value.prState, t.value.status === 'offered'], loadJira, { immediate: true })

function moveJira (m) {
  $q.dialog({
    title: `Move ${t.value.ticketKey} to ${m.to}?`,
    message: `From ${jiraInfo.value?.status || 'its current status'} to ${m.to} in Jira (the "${m.name}" step). It shows under your name.${m.why ? `\n\nSuggested because ${m.why}.` : ''}`,
    style: 'white-space: pre-wrap',
    cancel: { flat: true, noCaps: true },
    ok: { unelevated: true, noCaps: true, color: 'primary', label: `Move to ${m.to}` }
  }).onOk(async () => { await act('jira', 'jira', { transition: String(m.id) }); loadJira() })
}

function complete () {
  const left = leftOver.value
  $q.dialog({
    title: 'Mark this task complete?',
    message: `${left.length ? `Still waiting, and left as it is: ${left.join(', ')}. Nothing is committed or posted.\n\n` : 'Nothing is committed or posted. '}It moves to Done. New review comments on its PR still come back into this chat.`,
    style: 'white-space: pre-wrap',
    cancel: { flat: true, noCaps: true },
    ok: { unelevated: true, noCaps: true, color: 'positive', label: 'Complete' }
  }).onOk(() => act('complete', 'complete'))
}

function close () {
  $q.dialog({
    title: 'Close this task?',
    message: 'The chat and its worktree stay; nothing is committed or posted. New comments on the same PR start a new task.',
    cancel: { flat: true, noCaps: true },
    ok: { flat: true, noCaps: true, color: 'negative', label: 'Close task' }
  }).onOk(() => act('close', 'close'))
}
</script>

<style scoped>
/* the scorecard: one cell per number, two across on a phone, four on a wider screen */
.ah-score { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 6px; }
@media (min-width: 600px) { .ah-score { grid-template-columns: repeat(4, minmax(0, 1fr)); } }
.ah-score-cell { min-width: 0; padding: 6px 10px; border-radius: 10px; background: var(--ah-surface); border: 1px solid var(--ah-border); }
/* the score: a number with its grade (the word carries it, the colour only helps), and one bar per part */
.ah-score-num { flex: none; min-width: 46px; height: 46px; padding: 0 6px; border-radius: 12px; display: grid; place-items: center; font-size: 20px; font-weight: 700; font-variant-numeric: tabular-nums; background: var(--ah-surface); border: 1px solid var(--ah-border); }
.ah-score-num.is-great { color: var(--q-positive); }
.ah-score-num.is-good { color: var(--ah-link); }
.ah-score-num.is-fair { color: var(--q-warning); }
.ah-score-num.is-poor { color: var(--q-negative); }
.ah-part-bar { flex: none; width: 56px; height: 6px; border-radius: 3px; background: var(--ah-border); overflow: hidden; }
.ah-part-bar i { display: block; height: 100%; border-radius: 3px; background: var(--ah-ramp); }
.ah-score-cell:focus-visible { outline: 2px solid var(--q-primary); outline-offset: 1px; }
.ah-clamp-2 { display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; overflow-wrap: anywhere; }
</style>
