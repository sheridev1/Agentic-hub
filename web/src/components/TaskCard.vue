<template>
  <div class="ah-toolbar q-px-md q-py-sm ah-task">
    <div class="row items-center no-wrap q-gutter-x-sm">
      <span class="ah-pill is-small" :class="t.working ? 'is-live' : pill.cls">{{ t.working ? (t.phaseLabel || 'Working') : pill.label }}<template v-if="t.working && t.phaseAt"> · {{ mins(t.phaseAt) }}</template></span>
      <div class="col ellipsis text-body2 text-weight-medium" style="min-width: 0">{{ headline }}</div>
      <span v-if="t.costUsd" class="text-caption text-muted">${{ t.costUsd.toFixed(2) }}</span>
      <a v-if="t.prUrl" :href="t.prUrl" target="_blank" class="text-caption">PR #{{ t.pr }}</a>
      <q-btn flat round dense size="sm" :icon="open ? 'expand_less' : 'expand_more'" :aria-label="open ? 'Hide details' : 'Show details'" @click="open = !open" />
    </div>
    <div class="text-caption text-muted q-mt-xs" style="overflow-wrap: anywhere">{{ checks }}</div>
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

    <div v-if="open" class="q-mt-sm column q-gutter-y-sm ah-scrollbox" style="max-height: 46vh">
      <template v-if="isAsk">
        <div class="ah-draft text-body2" style="white-space: pre-wrap; overflow-wrap: anywhere">{{ t.ask.text }}</div>
        <div class="text-caption text-muted">{{ askWhere }}<template v-if="t.ask.url"> · <a :href="t.ask.url" target="_blank">open in Google Chat</a></template></div>
        <div v-if="r?.answer" class="text-body2" style="white-space: pre-wrap; overflow-wrap: anywhere"><b>Answer:</b> {{ r.answer }}</div>
        <div v-if="r?.needsBuilder" class="ah-alert is-warn">Needs a builder: {{ r.builderWhy }}</div>
        <div v-if="t.ask.replySent || (r?.reply && t.ask.space)" class="column q-gutter-y-xs">
          <div class="text-caption text-weight-medium">{{ t.ask.replySentAt ? `Sent to ${t.ask.from}` : `Reply to ${t.ask.from} (not sent)` }}</div>
          <div class="ah-draft text-body2" style="white-space: pre-wrap">{{ t.ask.replySent || r.reply }}</div>
        </div>
      </template>
      <div v-if="t.brief" class="text-caption" style="white-space: pre-wrap"><b>{{ t.briefFrom === 'ask' ? 'From the answer agent:' : "Brain's note:" }}</b> {{ t.brief }}</div>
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

      <div v-if="r?.review || r?.qa" class="text-caption column q-gutter-y-xs">
        <div v-if="r.review"><b>code-review:</b> {{ r.review.summary }}</div>
        <div v-if="r.qa"><b>QA ({{ r.qa.status }}):</b> {{ r.qa.summary }}</div>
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

      <div v-if="t.log?.length" class="text-caption text-muted column">
        <div v-for="(l, i) in t.log.slice(-6)" :key="i">{{ time(l.at) }} · {{ l.text }}</div>
      </div>
    </div>

    <div class="row q-gutter-sm q-mt-sm items-center">
      <q-btn v-if="!isAsk" flat dense no-caps class="ah-ghost" icon="difference" label="Changes" :disable="!!t.worktreeRemoved" @click="emit('diff')" />
      <q-btn v-if="canSendReply" unelevated rounded no-caps color="primary" icon="send" label="Send reply" :loading="busy === 'chat-reply'" :disable="!!busy || !!t.acting" @click="sendReply" />
      <q-btn v-if="isAsk && r?.reply && !t.ask.space" flat dense no-caps class="ah-ghost" icon="content_copy" label="Copy reply" @click="copyReply" />
      <q-btn v-if="canStartBuilder && r?.needsBuilder" unelevated rounded no-caps color="primary" icon="build" :label="r.builderMode === 'investigate' ? 'Start builder to investigate' : 'Start builder'" :loading="busy === 'builder'" :disable="!!busy" @click="startBuilder(r.builderMode || 'build')" />
      <q-btn v-if="steps.length" unelevated rounded no-caps :color="shipColor" icon="rocket_launch" label="Ship" :loading="busy === 'ship'" :disable="t.working" @click="ship" />
      <q-btn v-if="waitingReplies.length && !editing" flat dense no-caps class="ah-ghost" icon="edit" label="Edit replies" @click="startEdit" />
      <q-btn v-else-if="editing" flat dense no-caps class="ah-ghost" label="Done editing" @click="editing = false" />
      <q-btn v-if="t.canTellTeam" unelevated rounded no-caps color="primary" icon="campaign" label="Tell the team" :loading="busy === 'team'" @click="tellTeam" />
      <q-btn v-if="t.kind === 'ticket' && t.mode === 'investigate' && t.status === 'ready'" unelevated rounded no-caps color="primary" icon="build" label="Start fixing" :loading="busy === 'start'" @click="act('start', 'start', { mode: 'build' })" />
      <q-btn v-if="t.status === 'failed'" flat dense no-caps class="ah-ghost" icon="replay" label="Try again" :loading="busy === 'start'" @click="act('start', 'start')" />
      <q-btn v-if="t.prState && !t.worktreeRemoved" flat dense no-caps class="ah-ghost" icon="delete_sweep" label="Remove worktree" :loading="busy === 'rm'" @click="removeWorktree" />
      <q-space />
      <q-btn v-if="canComplete" flat dense no-caps color="positive" icon="task_alt" label="Complete" :loading="busy === 'complete'" :disable="!!busy || !!t.acting" @click="complete" />
      <q-btn flat round dense size="sm" icon="more_horiz" class="ah-ghost" aria-label="More actions">
        <q-menu auto-close>
          <q-list dense style="min-width: 200px">
            <q-item v-if="canCommit" clickable :disable="t.working" @click="commit"><q-item-section>Commit & push only</q-item-section></q-item>
            <q-item v-if="waitingReplies.length" clickable :disable="t.working" @click="postReplies"><q-item-section>Post replies only</q-item-section></q-item>
            <q-item v-if="t.kind === 'ticket' && t.commits?.length && !t.pr" clickable :disable="t.working" @click="openPr"><q-item-section>Open PR only</q-item-section></q-item>
            <q-item v-if="!isAsk && t.worktree && !t.worktreeRemoved" clickable :disable="t.working || !!busy" @click="bringLocal()"><q-item-section>Bring changes to my checkout</q-item-section></q-item>
            <q-item v-if="canStartBuilder" clickable @click="startBuilder('build')"><q-item-section>Start a builder to fix it</q-item-section></q-item>
            <q-item v-if="canStartBuilder" clickable @click="startBuilder('investigate')"><q-item-section>Start a builder to investigate</q-item-section></q-item>
            <q-item v-if="!['closed', 'running'].includes(t.status) && !t.working" clickable class="text-negative" @click="close"><q-item-section>Close task</q-item-section></q-item>
          </q-list>
        </q-menu>
      </q-btn>
    </div>
    <div v-if="!t.gate.ok && r?.files?.length && !t.gate.done" class="text-caption q-mt-xs" :class="t.gate.force ? 'text-warning' : 'text-muted'">Commit & push: {{ t.gate.why }}</div>
  </div>
</template>

<script setup>
import { useQuasar } from 'quasar'
import { computed, reactive, ref, watch } from 'vue'
import { TASK_STATUS, api, now } from '../store.js'

const props = defineProps({ task: { type: Object, required: true } })
const emit = defineEmits(['diff'])
const $q = useQuasar()
const t = computed(() => props.task)
const r = computed(() => t.value.result)
const open = ref(['ready', 'question', 'blocked', 'failed'].includes(props.task.status))
watch(() => t.value.status, s => { if (['ready', 'question', 'blocked', 'failed'].includes(s)) open.value = true })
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
const pill = computed(() => TASK_STATUS[t.value.status] || { label: t.value.status, cls: '' })
const isAsk = computed(() => t.value.kind === 'ask')
const askWhere = computed(() => {
  const a = t.value.ask || {}
  return !a.space ? 'You asked it here' : `${a.from} · ${a.dm ? 'direct message' : a.spaceName || 'a space'}${a.at ? ` · ${new Date(a.at).toLocaleString([], { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })}` : ''}`
})
const answered = computed(() => isAsk.value && !!r.value && !t.value.working && t.value.status !== 'running')
const canSendReply = computed(() => answered.value && !!t.value.ask.space && !!r.value.reply && !t.value.ask.replySentAt)
const canStartBuilder = computed(() => answered.value && !t.value.builderTaskId)
const headline = computed(() => isAsk.value
  ? `Question from ${t.value.ask.from === 'You' ? 'you' : t.value.ask.from}${t.value.ask.space ? ` · ${t.value.ask.dm ? 'DM' : t.value.ask.spaceName || 'Google Chat'}` : ''}`
  : t.value.kind === 'pr-comments'
  ? `${t.value.comments} review comment${t.value.comments === 1 ? '' : 's'} on PR #${t.value.pr}`
  : t.value.kind === 'pr-work' ? `PR #${t.value.pr} · ${t.value.branch}`
    : `${t.value.ticket}${t.value.mode === 'investigate' ? ' · investigate' : ''} · ${t.value.branch || 'branch not made yet'}`)
const replies = computed(() => r.value?.replies || [])
const waitingReplies = computed(() => replies.value.filter(x => !x.postedAt))
const canCommit = computed(() => r.value?.files?.length && !r.value.committed && (t.value.gate.ok || t.value.gate.force))
// what Ship does, in order (the server does the same)
const steps = computed(() => [
  canCommit.value && `commit ${r.value.files.length} file${r.value.files.length === 1 ? '' : 's'} and push to ${t.value.branch}`,
  waitingReplies.value.length && `post ${waitingReplies.value.length === 1 ? 'the reply' : `${waitingReplies.value.length} replies`} on PR #${t.value.pr}`,
  t.value.kind === 'ticket' && !t.value.pr && t.value.mode !== 'investigate' && (t.value.commits?.length || canCommit.value) && `open a PR from ${t.value.branch} into develop`
].filter(Boolean))
const canComplete = computed(() => ['ready', 'question', 'blocked', 'failed'].includes(t.value.status) && !t.value.working)
// what is still waiting, named in the Complete dialog (the server names the same in the task's log)
const leftOver = computed(() => [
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
    if (!x || t.value.status === 'running') return 'The answer agent is on it: Sonnet, read-only, on develop. Nothing is sent.'
    return [`${x.confidence} confidence`, x.needsBuilder ? 'needs a builder' : 'no builder needed', t.value.builderTaskId && 'a builder took it over',
      t.value.ask.space && (t.value.ask.replySentAt ? 'reply sent' : x.reply ? 'reply not sent' : 'no reply drafted')].filter(Boolean).join(' · ')
  }
  if (!x) return t.value.working || t.value.status === 'running' ? 'The builder is working: checking each point, fixing, then code-review and QA. Nothing is committed.' : 'No report yet.'
  const parts = []
  if (x.review) parts.push(`code-review: ${x.review.ran ? 'ran' : 'not run'}`)
  parts.push(`QA: ${x.qa?.status || 'not run'}`)
  if (x.files?.length) parts.push(`${x.files.length} file${x.files.length === 1 ? '' : 's'}, +${x.size?.added || 0} −${x.size?.removed || 0}`)
  parts.push(x.committed ? `committed ${x.committed}` : x.files?.length ? 'not committed' : 'no code change')
  if (replies.value.length) parts.push(`${replies.value.length - waitingReplies.value.length} of ${replies.value.length} replies posted`)
  return parts.join(' · ')
})
const time = ts => new Date(ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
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
    title: `Send to ${a.from}`,
    message: `In Google Chat, ${a.dm ? 'in your direct messages' : `in its thread in ${a.spaceName || 'the space'}`}, as you. Edit it first if you like.`,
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
    title: mode === 'investigate' ? 'Start a builder to investigate' : 'Start a builder to fix it',
    message: `It gets the question and everything the answer agent found, in its own chat and worktree (Opus, with code-review and QA${mode === 'investigate' ? ', no code change' : ''}). Which Jira ticket is the work for?`,
    prompt: { model: r.value?.ticket || '', type: 'text', outlined: true, dense: true, placeholder: 'FM-1234' },
    cancel: { flat: true, noCaps: true },
    ok: { unelevated: true, noCaps: true, color: 'primary', label: 'Start builder' }
  }).onOk(ticket => act('builder', 'builder', { ticket: String(ticket || '').trim(), mode }))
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
