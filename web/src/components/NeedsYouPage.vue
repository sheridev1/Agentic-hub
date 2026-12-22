<template>
  <q-page class="ah-page" style="max-width: 880px">
    <div class="ah-page-head">
      <div class="text-h6 text-weight-bold">Needs you</div>
      <div class="text-body2 text-muted">Nothing here goes out until you tap Send or Post. Each one posts exactly the text shown, to exactly that place.</div>
    </div>

    <div v-if="!total" class="column items-center text-muted q-pa-xl text-center">
      <q-icon name="task_alt" size="44px" class="q-mb-sm" style="opacity: 0.5" />
      Nothing waiting for you.
    </div>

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
      <div class="ah-section-title">Builders asking</div>
      <div class="column q-gutter-y-sm q-mb-lg">
        <div v-for="t in questions" :key="t.id" class="ah-card q-pa-md column q-gutter-y-sm">
          <div class="row items-center q-gutter-x-sm no-wrap">
            <q-icon :name="t.status === 'blocked' ? 'block' : 'help_outline'" color="warning" size="20px" />
            <div class="col text-weight-medium ellipsis">{{ t.title }}</div>
            <span v-if="t.status === 'blocked'" class="ah-chip">Blocked</span>
          </div>
          <div class="text-body2 ah-clamp-q">{{ t.result?.question || t.result?.summary }}</div>
          <div class="row items-center q-gutter-sm">
            <q-btn unelevated rounded no-caps color="primary" label="Answer in the Brain chat" @click="go(`#/chat/${d.brainChatId}`)" />
            <q-btn v-if="t.chatId" flat dense no-caps class="ah-ghost" label="See the builder" @click="go(`#/chat/${t.chatId}`)" />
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
          <div v-if="x.type === 'jira-worklog' && !b.jiraToken" class="ah-alert is-warn">To log time as you, add JIRA_API_TOKEN to .env (README → One Brain). Until then, copy it.</div>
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
      <div class="ah-section-title">Clean up worktrees</div>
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
  </q-page>
</template>

<script setup>
import { useQuasar } from 'quasar'
import { computed, ref, watch } from 'vue'
import { api, askReason, go, state } from '../store.js'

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
const total = computed(() => drafts.value.length + proposed.value.length + questions.value.length + cleanup.value.length + (d.value?.plan?.standup ? 1 : 0) + (b.value.ppl?.ok === false ? 1 : 0))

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
.ah-clean { align-items: flex-start; padding: 6px 4px; border-radius: 8px; }
.ah-clamp-q { display: -webkit-box; -webkit-line-clamp: 8; -webkit-box-orient: vertical; overflow: hidden; white-space: pre-wrap; overflow-wrap: anywhere; }
.ah-chip { font-size: 11px; font-weight: 500; color: var(--ah-muted); background: var(--ah-surface); border-radius: 999px; padding: 1px 8px; white-space: nowrap; }
.ah-clean:hover { background: var(--ah-surface); }
</style>
