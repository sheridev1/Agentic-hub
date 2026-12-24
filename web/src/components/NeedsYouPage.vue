<template>
  <q-page class="ah-page" :style="{ maxWidth: tab === 'other' ? '880px' : '1180px' }">
    <div class="ah-page-head"><div>
      <h1>Inbox</h1>
      <p>Everything waiting for your decision. Nothing is sent until you press Send.</p></div>
      <q-btn v-if="clearable.length" flat dense no-caps class="ah-btn-quiet q-px-sm" icon="clear_all" label="Clear all" :loading="busy === 'clear'" @click="clearAll" />
    </div>

    <div v-if="hasOther || tab === 'other'" class="ah-tabs q-mb-lg" role="tablist" aria-label="Inbox">
      <button type="button" role="tab" :aria-selected="tab === 'replies'" :class="{ 'is-on': tab === 'replies' }" @click="go('#/needs')">Replies <span>{{ replies.length }}</span></button>
      <button type="button" role="tab" :aria-selected="tab === 'other'" :class="{ 'is-on': tab === 'other' }" @click="go('#/needs/other')">Other approvals <span>{{ total - replies.length }}</span></button>
    </div>

    <template v-if="tab === 'replies'">
      <div v-if="!replies.length" class="ah-card ah-empty"><b>You're up to date</b>When someone messages you, a drafted reply appears here for you to check and send.</div>
      <div v-else class="ah-mail ah-card">
        <div v-if="!mobile || !picked1" class="ah-mail-list" role="list">
          <div v-for="{ t, more } in people" :key="t.id" role="listitem">
            <button type="button" :class="{ 'is-on': current?.t.id === t.id }" :aria-current="current?.t.id === t.id || undefined" @click="go(`#/needs/${t.id}`)">
              <span class="ah-avatar" :style="tint(t.ask.from)" aria-hidden="true">{{ initials(t.ask.from) }}</span>
              <span class="ah-mail-text">
                <span class="ah-mail-top"><b>{{ t.ask.from }}</b><span v-if="more.length" class="ah-chip">{{ more.length + 1 }}</span><span>{{ ago(Date.parse(t.ask.lastAt || t.ask.at) || t.createdAt, true) }}</span></span>
                <span class="ah-mail-snip">{{ plain(t.ask.text) }}</span>
              </span>
            </button>
          </div>
        </div>
        <div v-if="current && (!mobile || picked1)" class="ah-mail-pane">
          <q-btn v-if="mobile" flat dense no-caps class="ah-ghost q-mb-sm" icon="arrow_back" label="All messages" @click="go('#/needs')" />
          <reply-card :key="current.t.id" :task="current.t" />
          <details v-if="current.more.length" class="ah-more q-mt-xl">
            <summary>{{ current.more.length }} earlier message{{ current.more.length === 1 ? '' : 's' }} from {{ current.t.ask.from }}</summary>
            <reply-card v-for="x in current.more" :key="x.id" :task="x" class="ah-earlier" />
          </details>
        </div>
      </div>
    </template>
    <template v-else>
    <div v-if="!hasOther" class="ah-card ah-empty"><b>Nothing else needs you</b>Drafts and plans to approve appear here.</div>

    <!-- PPL sign-in: PPL emails a code, you type it here -->
    <template v-if="b.ppl?.enabled && b.ppl.ok === false">
      <div class="ah-section-title">PPL</div>
      <div class="ah-card q-pa-md column q-gutter-y-sm q-mb-lg">
        <div class="row items-center no-wrap q-gutter-x-sm">
          <q-icon name="lock_clock" size="20px" color="warning" />
          <div class="col text-weight-medium">Your PPL sign-in has expired</div>
        </div>
        <div class="text-body2 text-muted">Sign in again so your day log can be posted. PPL emails you a code; the new sign-in works at once in Agent Hub and Claude Code, with no restart.</div>
        <div class="row q-col-gutter-sm items-center">
          <q-input v-model="pplEmail" dense outlined type="email" label="PPL email" class="col-12 col-sm-7" :disable="pplStep === 'code'" />
          <div class="col-12 col-sm-5">
            <q-btn v-if="pplStep !== 'code'" unelevated rounded no-caps color="primary" icon="mail" label="Email me a code" class="full-width" :loading="busy === 'ppl'" :disable="!pplEmail" @click="pplCode" />
          </div>
        </div>
        <div v-if="pplStep === 'code'" class="row q-col-gutter-sm items-center">
          <q-input v-model="pplOtp" dense outlined label="Code from the email" inputmode="numeric" autocomplete="one-time-code" class="col-12 col-sm-7" @keyup.enter="pplSignIn" />
          <div class="col-12 col-sm-5 row no-wrap q-gutter-x-sm">
            <q-btn unelevated rounded no-caps color="primary" label="Sign in" class="col" :loading="busy === 'ppl'" :disable="!pplOtp" @click="pplSignIn" />
            <q-btn flat dense no-caps class="ah-ghost" label="Resend" @click="pplCode" />
          </div>
        </div>
      </div>
    </template>

    <!-- standup -->
    <template v-if="d?.plan?.standup">
      <div class="ah-section-title">Standup</div>
      <div class="ah-card q-pa-md column q-gutter-y-sm q-mb-lg">
        <div class="row items-center no-wrap q-gutter-x-sm">
          <q-icon name="record_voice_over" size="20px" class="text-primary" />
          <div class="col text-weight-medium">Today's update</div>
          <span v-if="d.standupPostedAt" class="ah-pill is-live is-small">Posted {{ time(d.standupPostedAt) }}</span>
        </div>
        <q-input v-if="editing === 'standup'" v-model="text" type="textarea" autogrow outlined dense :input-style="{ maxHeight: '40vh' }" />
        <div v-else class="ah-draft">{{ d.plan.standup }}</div>
        <div class="row q-gutter-sm items-center">
          <q-btn unelevated rounded no-caps color="primary" icon="send" :label="b.standupTarget ? `Post to ${b.standupTarget}` : 'Post…'" :loading="busy === 'standup'" @click="postStandup(false)" />
          <q-btn flat dense no-caps class="ah-ghost" icon="content_copy" label="Copy" @click="copy(editing === 'standup' ? text : d.plan.standup)" />
          <q-btn v-if="editing !== 'standup'" flat dense no-caps class="ah-ghost" icon="edit" label="Edit" @click="edit('standup', d.plan.standup)" />
          <q-btn v-else flat dense no-caps class="ah-ghost" label="Done editing" @click="editing = ''" />
          <q-btn v-if="!d.standupPostedAt" flat dense no-caps class="ah-ghost" icon="refresh" label="Update" :loading="busy === 'replan'" @click="update('replan')"><q-tooltip max-width="280px">Gather again and plan again, so the standup says what is true now</q-tooltip></q-btn>
          <q-space />
          <q-btn v-if="b.standupTarget" flat dense no-caps class="ah-ghost" label="Change where" @click="postStandup(true)" />
        </div>
      </div>
    </template>

    <template v-if="questions.length">
      <div class="ah-section-title">Questions about your work</div>
      <div class="column q-gutter-y-sm q-mb-lg">
        <div v-for="t in questions" :key="t.id" class="ah-card q-pa-md column q-gutter-y-sm">
          <div class="row items-center q-gutter-x-sm no-wrap">
            <q-icon :name="t.status === 'blocked' ? 'block' : 'help_outline'" color="warning" size="20px" />
            <div class="col text-weight-medium ellipsis">{{ t.title }}</div>
            <span v-if="t.status === 'blocked'" class="ah-chip">Blocked</span>
          </div>
          <div class="text-body2 ah-clamp-q">{{ t.result?.question || t.result?.summary }}</div>
          <div class="row items-center q-gutter-sm">
            <q-btn unelevated rounded no-caps color="primary" label="Answer" @click="go(`#/chat/${d.brainChatId}`)" />
            <q-btn v-if="t.chatId" flat dense no-caps class="ah-ghost" label="See the work" @click="go(`#/chat/${t.chatId}`)" />
            <q-space />
            <q-btn flat dense no-caps color="negative" icon="close" label="Drop" @click="drop(t)" />
          </div>
        </div>
      </div>
    </template>

    <template v-if="drafts.length">
      <div class="ah-section-title">Drafts</div>
      <div class="column q-gutter-y-sm q-mb-lg">
        <div v-for="x in drafts" :key="x.id" class="ah-card q-pa-md column q-gutter-y-sm">
          <div class="row items-center q-gutter-x-sm no-wrap">
            <q-icon :name="TYPES[x.type].icon" size="20px" class="text-primary" />
            <div class="col" style="min-width: 0">
              <div class="text-weight-medium ellipsis">{{ x.title }}</div>
              <div class="text-caption text-muted ellipsis">{{ TYPES[x.type].label }} · {{ where(x) }}</div>
            </div>
          </div>
          <q-input v-if="editing === x.id" v-model="text" type="textarea" autogrow outlined dense :input-style="{ maxHeight: '40vh' }" />
          <div v-else class="ah-draft">{{ x.text }}</div>
          <div v-if="x.type === 'git-commit-push'" class="text-caption text-muted" style="overflow-wrap: anywhere">Files: {{ x.target.files.join(', ') }}<br>In: {{ x.target.path }}</div>
          <div class="text-caption text-muted">Why: {{ x.why }}</div>
          <div v-if="x.type === 'jira-worklog' && !b.jiraToken" class="ah-alert is-warn">Jira is not connected, so time can't be logged for you yet. Copy it for now.</div>
          <div v-if="x.error" class="ah-alert is-error">Last try failed: {{ x.error }}</div>
          <div class="row q-gutter-sm items-center">
            <template v-if="x.type === 'note'">
              <q-btn unelevated rounded no-caps color="primary" icon="content_copy" label="Copy" @click="copy(x.text)" />
              <q-btn v-if="x.target?.url" flat dense no-caps class="ah-ghost" icon="open_in_new" label="Open" :href="x.target.url" target="_blank" />
            </template>
            <q-btn v-else unelevated rounded no-caps color="primary" icon="send" :label="TYPES[x.type].send" :loading="busy === x.id" @click="send(x)" />
            <q-btn v-if="x.type !== 'note'" flat dense no-caps class="ah-ghost" icon="content_copy" label="Copy" @click="copy(editing === x.id ? text : x.text)" />
            <q-btn v-if="editing !== x.id && x.type !== 'git-push'" flat dense no-caps class="ah-ghost" icon="edit" label="Edit" @click="edit(x.id, x.text)" />
            <q-btn v-else-if="editing === x.id" flat dense no-caps class="ah-ghost" label="Done editing" @click="editing = ''" />
            <q-btn v-if="x.type === 'ppl-day'" flat dense no-caps class="ah-ghost" icon="refresh" label="Update" :loading="busy === (x.target.kind === 'end' ? 'wrap' : 'replan')" @click="update(x.target.kind === 'end' ? 'wrap' : 'replan')">
              <q-tooltip max-width="280px">{{ x.target.kind === 'end' ? 'Write the wrap-up and this draft again from Jira and the task chats as they are now' : 'Gather again and plan again; this draft is redrafted from the new plan' }}</q-tooltip>
            </q-btn>
            <q-space />
            <q-btn flat dense no-caps color="negative" label="Discard" :disable="busy === x.id" @click="discard(x)" />
          </div>
        </div>
      </div>
    </template>

    <template v-if="proposed.length">
      <div class="ah-section-title">Today's plan: approve to start</div>
      <div class="ah-card q-pa-md column q-gutter-y-md q-mb-lg">
        <div v-for="t in proposed" :key="t.id" class="column q-gutter-y-xs">
          <div class="row no-wrap items-center q-gutter-x-sm">
            <q-checkbox v-model="picked" :val="t.id" dense />
            <div class="col text-weight-medium" style="min-width: 0"><span v-if="t.order" class="text-muted">{{ t.order }}. </span>{{ t.title }}</div>
            <q-btn flat round dense size="sm" icon="close" class="ah-ghost" aria-label="Drop this task" @click="drop(t)"><q-tooltip>Drop</q-tooltip></q-btn>
          </div>
          <div class="text-caption text-muted q-pl-lg">{{ t.instructions }}</div>
          <ul class="text-caption q-my-none q-pl-xl"><li v-for="a in t.acceptance" :key="a">{{ a }}</li></ul>
        </div>
        <q-btn unelevated rounded no-caps color="primary" icon="play_arrow" class="self-start" :disable="!picked.length" :label="`Approve plan · ${picked.length} item${picked.length === 1 ? '' : 's'}`" @click="goPicked" />
      </div>
    </template>

    <!-- worktree clean-up -->
    <template v-if="cleanup.length">
      <div class="ah-section-title">Clean up old work folders</div>
      <div class="ah-card q-pa-md column q-gutter-y-sm q-mb-lg">
        <div class="text-body2 text-muted">These hold nothing of yours: no changed or new files, no unpushed commits. Removing one deletes its folder only; branches stay.</div>
        <div class="ah-scrollbox column no-wrap q-gutter-y-xs" style="max-height: 320px">
          <q-checkbox v-for="c in cleanup" :key="c.path" v-model="toRemove" :val="c.path" dense class="ah-clean">
            <div class="column">
              <span class="text-body2 text-weight-medium">{{ c.branch }}</span>
              <span class="text-caption text-muted">{{ c.reason }} · {{ c.path }}</span>
            </div>
          </q-checkbox>
        </div>
        <q-btn unelevated rounded no-caps color="primary" icon="delete_sweep" class="self-start" :disable="!toRemove.length" :loading="busy === 'cleanup'" :label="`Remove ${toRemove.length} worktree${toRemove.length === 1 ? '' : 's'}`" @click="removeWorktrees" />
      </div>
    </template>
    </template>
  </q-page>
</template>

<script setup>
import { useQuasar } from 'quasar'
import { computed, ref, watch } from 'vue'
import { ago, api, askReason, go, plain, repliesToSend, state, tint } from '../store.js'
import ReplyCard from './ReplyCard.vue'

const $q = useQuasar()
const busy = ref('')
const editing = ref('')
const text = ref('')
const b = computed(() => state.brain || {})
const d = computed(() => state.brain?.day)
const drafts = computed(() => (d.value?.drafts || []).filter(x => ['waiting', 'sending'].includes(x.status)))
const proposed = computed(() => (d.value?.tasks || []).filter(t => ['proposed', 'proposed-later'].includes(t.status)))
const questions = computed(() => (d.value?.tasks || []).filter(t => ['question', 'blocked'].includes(t.status)))
const cleanup = computed(() => d.value?.cleanup || [])
const replies = computed(repliesToSend)
const total = computed(() => replies.value.length + drafts.value.length + proposed.value.length + questions.value.length + cleanup.value.length + (d.value?.plan?.standup ? 1 : 0) + (b.value.ppl?.ok === false ? 1 : 0))

const hasOther = computed(() => total.value > replies.value.length)
const tab = computed(() => state.route.id === 'other' || (!replies.value.length && hasOther.value && !state.route.id) ? 'other' : 'replies')
const mobile = computed(() => $q.screen.lt.md)
// one line per person and conversation, newest first, their earlier unanswered messages with it
const people = computed(() => {
  const by = new Map()
  for (const t of replies.value) {
    const key = t.ask.jira ? t.id : `${t.ask.from}|${t.ask.space}`
    by.has(key) ? by.get(key).more.push(t) : by.set(key, { t, more: [] })
  }
  return [...by.values()]
})
const has = (p, id) => p.t.id === id || p.more.some(x => x.id === id)
const picked1 = computed(() => people.value.find(p => has(p, state.route.id)))
// after one is sent, the one that took its place in the list opens
const place = ref(0)
watch(() => people.value.findIndex(p => has(p, state.route.id)), i => { if (i >= 0) place.value = i })
const current = computed(() => picked1.value || people.value[Math.min(place.value, people.value.length - 1)])
const initials = n => n.split(/\s+/).map(x => x[0]).slice(0, 2).join('').toUpperCase()

// PPL sign-in
const pplEmail = ref(state.brain?.ppl?.email || '')
const pplOtp = ref('')
const pplStep = ref('email')
async function pplCode () {
  busy.value = 'ppl'
  try {
    const r = await api('/api/ppl/code', { method: 'POST', body: { email: pplEmail.value.trim() } })
    pplStep.value = 'code'
    $q.notify({ type: 'positive', message: r.message })
  } catch (e) { fail(e) } finally { busy.value = '' }
}
async function pplSignIn () {
  busy.value = 'ppl'
  try {
    state.brain = await api('/api/ppl/login', { method: 'POST', body: { email: pplEmail.value.trim(), code: pplOtp.value.trim() } })
    pplOtp.value = ''
    pplStep.value = 'email'
    $q.notify({ type: 'positive', message: 'Signed in to PPL' })
  } catch (e) { fail(e) } finally { busy.value = '' }
}
const picked = ref([])
const toRemove = ref([])
watch(proposed, list => { picked.value = list.map(t => t.id) }, { immediate: true })
watch(cleanup, list => { toRemove.value = list.map(c => c.path) }, { immediate: true })

const TYPES = {
  'bitbucket-comment': { label: 'Bitbucket comment', icon: 'chat_bubble_outline', send: 'Post comment' },
  'bitbucket-pr': { label: 'New pull request', icon: 'merge_type', send: 'Open PR' },
  'git-push': { label: 'Git push', icon: 'cloud_upload', send: 'Push' },
  'git-commit-push': { label: 'Commit & push your changes', icon: 'cloud_upload', send: 'Commit & push' },
  'chat-dm': { label: 'Google Chat message', icon: 'forum', send: 'Send message' },
  'jira-worklog': { label: 'Jira worklog', icon: 'schedule', send: 'Log time' },
  'ppl-day': { label: 'PPL day log', icon: 'badge', send: 'Post to PPL' },
  note: { label: 'To copy', icon: 'content_paste', send: '' }
}
const where = x => ({
  'bitbucket-comment': `PR #${x.target.pr}${x.target.parentCommentId ? ', as a reply' : ''}`,
  'bitbucket-pr': `${x.target.branch} → ${x.target.destination || 'develop'}`,
  'git-push': `to ${x.target.branch}`,
  'git-commit-push': `${x.target.files?.length || 0} file${x.target.files?.length === 1 ? '' : 's'} → ${x.target.branch}${x.target.behind ? `, after merging its ${x.target.behind} new commit${x.target.behind === 1 ? '' : 's'} from origin` : ''}${x.committed ? ` (committed ${x.committed}, push again)` : ''}`,
  'chat-dm': x.target.email,
  'jira-worklog': `${x.target.issue} · ${x.target.timeSpent}`,
  'ppl-day': `${x.target.kind === 'start' ? 'start of day' : 'end of day'}${x.target.location ? ` · ${x.target.location}` : ''}`,
  note: x.target?.url || 'copy and use it yourself'
})[x.type]
const time = ts => new Date(ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })

const fail = e => $q.notify({ type: 'negative', message: e.message })
const post = async (url, body) => { state.brain = await api(url, { method: 'POST', body: body ?? {} }) }
// Update: the start of day gathers and plans again; the end of day writes the wrap-up again from Jira as it is now
async function update (what) {
  busy.value = what
  try {
    await post(what === 'wrap' ? '/api/brain/wrapup/update' : '/api/brain/start')
    $q.notify({ type: 'info', message: what === 'wrap' ? 'Updating the end of day from Jira and the task chats' : 'Gathering and planning again' })
  } catch (e) { fail(e) } finally { busy.value = '' }
}

function edit (id, current) { editing.value = id; text.value = current }

function send (x) {
  const body = editing.value === x.id ? text.value : x.text
  $q.dialog({
    title: TYPES[x.type].send,
    message: `${where(x)}\n\n${body.length > 600 ? body.slice(0, 600) + '…' : body}`,
    style: 'white-space: pre-wrap',
    cancel: { flat: true, noCaps: true, label: 'Cancel' },
    ok: { unelevated: true, noCaps: true, color: 'primary', label: TYPES[x.type].send }
  }).onOk(() => sendNow(x, body))
}

async function sendNow (x, body, extra = {}) {
  busy.value = x.id
  try {
    await post(`/api/brain/drafts/${x.id}/send`, { text: body, ...extra })
    editing.value = ''
    $q.notify({ type: 'positive', message: x.type === 'git-push' ? 'Pushed' : x.type === 'git-commit-push' ? 'Committed and pushed' : x.type === 'jira-worklog' ? 'Time logged' : 'Sent' })
  } catch (e) {
    // PPL refused the office check-in: no location, or not at that office. Offer to post it unverified.
    if (e.status === 428 && x.type === 'ppl-day') {
      $q.dialog({
        title: 'Office location not confirmed',
        message: `${e.message.replace(/^Not sent: /, '')}\n\nPost it anyway? PPL records it as not location-verified.`,
        style: 'white-space: pre-wrap',
        cancel: { flat: true, noCaps: true, label: 'Don\'t post' },
        ok: { flat: true, noCaps: true, color: 'warning', label: 'Post without location' }
      }).onOk(() => sendNow(x, body, { unverified: true }))
    } else fail(e)
  } finally { busy.value = '' }
}

// First Post asks where (a Chat space link or an email); later Posts go to the same place after a confirm.
function postStandup (choose) {
  const body = editing.value === 'standup' ? text.value : d.value.plan.standup
  const run = async target => {
    busy.value = 'standup'
    try {
      await post('/api/brain/standup', { text: body, ...(target ? { target } : {}) })
      editing.value = ''
      $q.notify({ type: 'positive', message: 'Standup posted' })
    } catch (e) { fail(e) } finally { busy.value = '' }
  }
  if (choose || !b.value.standupTarget) {
    $q.dialog({
      title: 'Where does your standup go?',
      message: 'Paste the Google Chat space link (open the space and copy its address) or an email for a direct message. It posts as you, now and on later days.',
      prompt: { model: '', type: 'text', placeholder: 'https://chat.google.com/room/…', outlined: true, dense: true },
      cancel: { flat: true, noCaps: true, label: 'Cancel' },
      ok: { unelevated: true, noCaps: true, color: 'primary', label: 'Post' }
    }).onOk(target => target && run(target))
    return
  }
  $q.dialog({
    title: `Post to ${b.value.standupTarget}?`,
    message: body.length > 600 ? body.slice(0, 600) + '…' : body,
    style: 'white-space: pre-wrap',
    cancel: { flat: true, noCaps: true, label: 'Cancel' },
    ok: { unelevated: true, noCaps: true, color: 'primary', label: 'Post' }
  }).onOk(() => run())
}

const discard = x => askReason($q, { title: 'Discard this draft?', message: x.title, ok: 'Discard', color: 'negative' },
  reason => post(`/api/brain/drafts/${x.id}/discard`, { reason }).catch(fail))
const drop = t => askReason($q, { title: 'Drop this task?', message: t.title, ok: 'Drop', color: 'negative' },
  reason => post(`/api/brain/tasks/${t.id}/drop`, { reason }).catch(fail))
const goPicked = () => post('/api/brain/go', { taskIds: picked.value }).then(() => $q.notify({ type: 'positive', message: 'Plan approved: each item is now a task chat' }), fail)

// everything on the open tab at once; nothing is sent to anyone
const clearable = computed(() => tab.value === 'replies' ? replies.value : [...drafts.value.filter(x => x.status === 'waiting'), ...proposed.value, ...questions.value])
function clearAll () {
  const isReplies = tab.value === 'replies'
  const list = [...clearable.value]
  const n = list.length
  $q.dialog({
    title: isReplies ? `Clear ${n} message${n === 1 ? '' : 's'}?` : `Clear ${n} item${n === 1 ? '' : 's'}?`,
    message: isReplies ? 'Nothing is sent to anyone. The drafted replies are set aside, and you can still find them under Work, Done.' : 'The drafts are discarded and the suggested tasks are dropped. Nothing is sent or posted.',
    cancel: { flat: true, noCaps: true, label: 'Cancel' },
    ok: { unelevated: true, noCaps: true, color: 'negative', label: 'Clear all' }
  }).onOk(async () => {
    busy.value = 'clear'
    try {
      let left = 0
      if (isReplies) left = (await api('/api/tasks/clear-replies', { method: 'POST', body: { ids: list.map(t => t.id) } })).left
      else for (const x of list) await post(`/api/brain/${drafts.value.some(d => d.id === x.id) ? `drafts/${x.id}/discard` : `tasks/${x.id}/drop`}`).catch(() => { left++ })
      $q.notify({ type: left ? 'warning' : 'positive', message: left ? `Cleared ${n - left}. ${left} could not be cleared because they are still being worked on.` : 'All cleared. Nothing was sent.' })
    } catch (e) { fail(e) } finally { busy.value = '' }
  })
}

function removeWorktrees () {
  $q.dialog({
    title: `Remove ${toRemove.value.length} worktree${toRemove.value.length === 1 ? '' : 's'}?`,
    message: 'Their folders are deleted. Nothing in them is yours to lose, and the branches stay.',
    cancel: { flat: true, noCaps: true, label: 'Cancel' },
    ok: { unelevated: true, noCaps: true, color: 'negative', label: 'Remove' }
  }).onOk(async () => {
    busy.value = 'cleanup'
    try {
      await post('/api/brain/cleanup', { paths: toRemove.value })
      $q.notify({ type: 'positive', message: 'Worktrees removed' })
    } catch (e) { fail(e) } finally { busy.value = '' }
  })
}

async function copy (t) {
  try { await navigator.clipboard.writeText(t); $q.notify({ type: 'positive', message: 'Copied' }) } catch { fail(new Error('Could not copy; select the text instead')) }
}
</script>

<style scoped>
.ah-draft { white-space: pre-wrap; background: var(--ah-surface); border-radius: 10px; padding: 10px 12px; font-size: 14px; max-height: 40vh; overflow: auto; word-break: break-word; }
.ah-clean { max-width: 100%; flex-wrap: nowrap; overflow-wrap: anywhere; align-items: flex-start; padding: 6px 4px; border-radius: 8px; }
.ah-clamp-q { display: -webkit-box; -webkit-line-clamp: 8; -webkit-box-orient: vertical; overflow: hidden; white-space: pre-wrap; overflow-wrap: anywhere; }
.ah-chip { font-size: 11px; font-weight: 500; color: var(--ah-muted); background: var(--ah-surface); border-radius: 999px; padding: 1px 8px; white-space: nowrap; }
.ah-clean:hover { background: var(--ah-surface); }
.ah-clean :deep(.q-checkbox__label), .ah-clean .column { min-width: 0; }
.ah-clean .column > * { max-width: 100%; }
.ah-mail { display: grid; grid-template-columns: minmax(0, 1fr); overflow: hidden; }
.ah-mail-list button { display: flex; gap: 12px; align-items: center; width: 100%; padding: 12px 16px; border: 0; border-bottom: 1px solid var(--ah-border); background: none; color: inherit; font: inherit; text-align: left; cursor: pointer; }
.ah-mail-list button:hover { background: var(--ah-surface); }
.ah-mail-list button.is-on { background: var(--ah-accent-soft); }
.ah-mail-list button:focus-visible { outline: 2px solid var(--ah-link); outline-offset: -2px; }
.ah-mail-list .ah-avatar { flex: none; font-size: 13px; }
.ah-mail-text { flex: 1; min-width: 0; }
.ah-mail-top { display: flex; align-items: baseline; gap: 8px; font-size: 14px; }
.ah-mail-top b { flex: 1; min-width: 0; font-weight: 600; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.ah-mail-top span { flex: none; font-size: 12px; color: var(--ah-muted); }
.ah-mail-snip { display: block; margin-top: 2px; font-size: 13px; color: var(--ah-muted); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.ah-earlier + .ah-earlier { margin-top: 24px; padding-top: 24px; border-top: 1px solid var(--ah-border); }
.ah-mail-pane { padding: 16px; min-width: 0; }
@media (min-width: 1024px) {
  .ah-mail { grid-template-columns: 340px minmax(0, 1fr); height: calc(100dvh - 238px); min-height: 340px; }
  .ah-mail-list { overflow-y: auto; overscroll-behavior: contain; border-right: 1px solid var(--ah-border); }
  .ah-mail-pane { overflow-y: auto; padding: 24px 28px; }
}
</style>
