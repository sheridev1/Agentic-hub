<template>
  <q-page class="column no-wrap ah-chat-bg" :style-fn="offset => ({ height: `calc(100dvh - ${offset}px)` })">
    <div v-if="!chat" class="column items-center text-muted q-pa-xl">
      <q-icon name="chat_bubble_outline" size="40px" class="q-mb-sm" style="opacity: 0.5" />
      This chat no longer exists.
    </div>
    <template v-else>
      <div class="ah-toolbar row items-center no-wrap q-px-sm q-py-xs q-gutter-x-sm">
        <q-select :model-value="chat.model" :options="state.me.models" emit-value map-options dense borderless options-dense class="col ah-select-pill is-compact" aria-label="Model" @update:model-value="v => patch({ model: v })">
          <template #prepend><q-icon name="auto_awesome" size="16px" /></template>
        </q-select>
        <q-select :model-value="chat.permissionMode" :options="state.me.modes" emit-value map-options dense borderless options-dense class="col ah-select-pill is-compact" aria-label="Permissions" @update:model-value="v => patch({ permissionMode: v })">
          <template #prepend><q-icon name="shield" size="16px" /></template>
        </q-select>
        <q-btn v-if="mcpDown.length" flat round dense icon="power_off" color="warning" :aria-label="`${mcpDown.length} MCP server not connected`" @click="showInfo = true">
          <q-tooltip>Not connected: {{ mcpDown.map(m => m.name).join(', ') }}. Tap to reconnect.</q-tooltip>
        </q-btn>
        <q-btn flat round dense icon="difference" aria-label="Changes" @click="showDiff = true" />
        <q-btn flat round dense icon="more_vert" aria-label="Chat menu">
          <q-menu auto-close>
            <q-list style="min-width: 200px">
              <q-item clickable @click="renameChat"><q-item-section avatar><q-icon name="edit" /></q-item-section><q-item-section>Rename</q-item-section></q-item>
              <q-item clickable @click="fork"><q-item-section avatar><q-icon name="call_split" /></q-item-section><q-item-section>Fork chat</q-item-section></q-item>
              <q-item clickable @click="showInfo = true"><q-item-section avatar><q-icon name="info" /></q-item-section><q-item-section>Session info</q-item-section></q-item>
              <q-separator />
              <q-item clickable class="text-negative" @click="remove(false)"><q-item-section avatar><q-icon name="delete" /></q-item-section><q-item-section>Delete chat</q-item-section></q-item>
            </q-list>
          </q-menu>
        </q-btn>
      </div>

      <task-card v-if="task" :task="task" @diff="showDiff = true" />
      <watch-card v-else-if="WATCH[chat.kind] && state.watchers[chat.kind]?.chatId === chat.id" :wkey="chat.kind" compact />
      <div v-else-if="chat.kind === 'brain' && board" class="ah-toolbar row items-center no-wrap q-px-md q-py-xs q-gutter-x-sm text-caption">
        <span class="ah-pill is-info">Now</span>
        <div class="col ellipsis">{{ board.now || 'nothing yet' }}<span v-if="board.next?.length" class="text-muted"> · Next: {{ board.next.join(', ') }}</span></div>
        <q-btn flat dense no-caps size="sm" icon="inbox" label="Needs you" @click="go('#/needs')" />
      </div>

      <div ref="scroller" class="col scroll q-pa-md ah-chat-scroll" @scroll="onScroll">
        <div class="column no-wrap q-gutter-y-md" style="max-width: 820px; margin: 0 auto">
          <template v-if="loading">
            <q-skeleton v-for="n in 4" :key="n" type="rect" height="48px" animation="wave" class="rounded-borders" />
          </template>
          <div v-else-if="!items.length && !streaming" class="column items-center text-muted text-center q-pa-xl">
            <div class="ah-icon-chip q-mb-md" style="width: 56px; height: 56px; border-radius: 18px"><q-icon :name="WATCH[chat.kind]?.icon || 'smart_toy'" size="28px" /></div>
            <div class="text-body1 text-weight-medium">{{ WATCH[chat.kind]?.empty[0] || 'Start the conversation' }}</div>
            <div class="text-caption">{{ WATCH[chat.kind]?.empty[1] || 'Send a message to get going.' }}</div>
          </div>
          <message-item v-for="b in blocks" :key="b.id" :item="b" :active="active" />
          <message-item v-if="streaming || (chat.status === 'running' && !approvals.length)" :item="{ kind: 'typing', text: streaming }" />
          <div v-for="a in approvals" :key="a.id" class="ah-indent">
            <approval-card :approval="a" style="max-width: min(85%, 640px)" />
          </div>
        </div>
      </div>

      <div class="ah-composer q-px-sm q-pt-sm ah-safe-bottom">
        <div v-if="images.length" class="row q-gutter-xs q-mb-xs" style="max-width: 820px; margin: 0 auto">
          <div v-for="(img, i) in images" :key="i" class="relative-position">
            <img :src="img.preview" alt="Attached image" style="width: 56px; height: 56px; object-fit: cover; border-radius: 12px">
            <q-btn round dense size="xs" icon="close" color="dark" class="absolute-top-right" aria-label="Remove image" @click="images.splice(i, 1)" />
          </div>
        </div>
        <div class="row items-end no-wrap q-gutter-x-sm" style="max-width: 820px; margin: 0 auto">
          <div class="ah-composer-box col row items-end no-wrap">
            <q-btn flat round dense icon="add_photo_alternate" class="text-muted q-mb-xs" aria-label="Attach image" :disable="images.length >= 4" @click="fileInput.click()" />
            <q-input v-model="text" type="textarea" autogrow dense borderless class="col" :placeholder="task ? 'Ask the builder, or type: commit and push · post the reply' : WATCH[chat.kind]?.placeholder || 'Message'" :input-style="{ maxHeight: '30vh', padding: '8px 4px' }" enterkeyhint="send" v-on="enter" />
            <q-btn v-if="SR" flat round dense :icon="listening ? 'mic' : 'mic_none'" :class="listening ? 'text-negative' : 'text-muted'" class="q-mb-xs" aria-label="Dictate" @click="dictate" />
          </div>
          <q-btn v-if="chat.status === 'running' || chat.status === 'waiting'" round unelevated color="negative" icon="stop" aria-label="Stop" class="q-mb-xs" @click="stop" />
          <q-btn round unelevated color="primary" icon="arrow_upward" aria-label="Send" class="q-mb-xs" :disable="!text.trim()" :loading="sending" @click="send" />
        </div>
        <input ref="fileInput" type="file" accept="image/*" multiple hidden @change="addImages">
      </div>

      <diff-dialog v-model="showDiff" :chat-id="chat.id" />

      <q-dialog v-model="showInfo">
        <q-card style="width: 100%; max-width: 480px">
          <q-card-section class="text-subtitle1">Session info</q-card-section>
          <q-card-section class="q-pt-none text-body2 column q-gutter-y-xs">
            <div><b>Folder:</b> <span style="word-break: break-all">{{ chat.cwd }}</span></div>
            <div><b>Worktree:</b> {{ chat.worktree ? (chat.ownsWorktree ? 'yes (owned by this chat)' : 'yes (shared with the chat it was forked from)') : 'no — main checkout' }}</div>
            <div><b>Auth:</b> {{ chat.apiKeySource || 'not started yet' }}</div>
            <div><b>Cost:</b> ${{ (chat.costUsd || 0).toFixed(2) }}</div>
            <div class="row items-center no-wrap"><b class="col">MCP servers:</b><q-btn v-close-popup flat dense no-caps size="sm" color="primary" label="All sessions" @click="go('#/mcp')" /></div>
            <div v-for="m in chat.mcp || []" :key="m.name" class="q-pl-sm">
              <div class="row items-center no-wrap q-gutter-x-xs">
                <q-icon :name="m.status === 'connected' ? 'check_circle' : 'error'" :color="m.status === 'connected' ? 'positive' : 'warning'" />
                <span class="col ellipsis">{{ m.name }} <span class="text-grey">· {{ m.status }}</span></span>
                <q-btn v-if="m.status !== 'connected'" flat dense no-caps size="sm" color="primary" :loading="reconnecting === m.name" :disable="!mcpLive" label="Reconnect" @click="reconnect(m.name)" />
              </div>
              <div v-if="m.error" class="text-caption text-grey q-pl-lg" style="word-break: break-word">{{ m.error }}</div>
              <div v-if="m.status === 'needs-auth'" class="text-caption text-grey q-pl-lg">It needs a sign-in: run <code>/mcp</code> once in a Claude Code terminal, then reconnect here.</div>
            </div>
            <div v-if="!chat.mcp" class="q-pl-sm text-grey">Shown after the first message.</div>
            <div v-else-if="!mcpLive" class="q-pl-sm text-caption text-grey">The session is closed, so nothing is connected right now. Your next message starts it again and connects every server.</div>
          </q-card-section>
          <q-card-actions align="right"><q-btn v-close-popup flat label="Close" /></q-card-actions>
        </q-card>
      </q-dialog>
    </template>
  </q-page>
</template>

<script setup>
import { useQuasar } from 'quasar'
import { computed, nextTick, onMounted, ref, watch } from 'vue'
import { WATCH, api, chatById, enterSends, go, loadHistory, state, taskOfChat } from '../store.js'
import ApprovalCard from './ApprovalCard.vue'
import DiffDialog from './DiffDialog.vue'
import MessageItem from './MessageItem.vue'
import TaskCard from './TaskCard.vue'
import WatchCard from './WatchCard.vue'

const props = defineProps({ chatId: { type: String, required: true } })
const $q = useQuasar()
const SR = window.SpeechRecognition || window.webkitSpeechRecognition

const chat = computed(() => chatById(props.chatId))
const task = computed(() => taskOfChat(props.chatId))
const board = computed(() => chat.value?.kind === 'brain' && state.brain?.day?.brainChatId === props.chatId ? state.brain.day.state : null)
const items = computed(() => state.items[props.chatId] || [])
const streaming = computed(() => state.streaming[props.chatId] || '')
const approvals = computed(() => state.approvals.filter(a => a.chatId === props.chatId))
const active = computed(() => chat.value?.status === 'running' || chat.value?.status === 'waiting')
const blocks = computed(() => items.value.reduce((out, it) => {
  const step = it.kind === 'tool' || (it.sub && it.kind !== 'error')
  const last = out.at(-1)
  if (step && last?.kind === 'steps') last.items.push(it)
  else out.push(step ? { kind: 'steps', id: `steps:${it.id}`, items: [it] } : it)
  return out
}, []))

const scroller = ref(null)
const fileInput = ref(null)
const text = ref('')
const images = ref([])
const sending = ref(false)
const loading = ref(!state.items[props.chatId])
const listening = ref(false)
const showDiff = ref(false)
const showInfo = ref(false)
const mcpLive = ref(false)
const reconnecting = ref('')
// failed or waiting for a sign-in; 'disabled' and 'pending' are not problems the user needs to act on
const mcpDown = computed(() => (chat.value?.mcp || []).filter(m => m.status === 'failed' || m.status === 'needs-auth'))
let atBottom = true
let recognition

const fail = e => $q.notify({ type: 'negative', message: e.message })
const onScroll = () => {
  const el = scroller.value
  atBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 120
}
const toBottom = () => nextTick(() => { if (scroller.value) scroller.value.scrollTop = scroller.value.scrollHeight })

onMounted(async () => {
  if (loading.value && chat.value) await loadHistory(props.chatId).catch(fail)
  loading.value = false
  toBottom()
})

watch(() => [items.value.length, streaming.value.length, approvals.value.length], () => { if (atBottom) toBottom() })

const patch = body => api(`/api/chats/${props.chatId}`, { method: 'PATCH', body }).catch(fail)

// Session info shows the live MCP state (the stored list is only refreshed at start and after each turn)
watch(showInfo, async open => {
  if (!open) return
  try { mcpLive.value = (await api(`/api/chats/${props.chatId}/mcp`)).running } catch (e) { fail(e) }
})

async function reconnect (name) {
  reconnecting.value = name
  try {
    const s = await api(`/api/chats/${props.chatId}/mcp/reconnect`, { method: 'POST', body: { name } })
    $q.notify({ type: s.status === 'connected' ? 'positive' : 'warning', message: s.status === 'connected' ? `${name} reconnected` : `${name} is ${s.status}${s.error ? `: ${s.error}` : ''}` })
  } catch (e) {
    if (e.status === 409) mcpLive.value = false
    fail(e)
  } finally { reconnecting.value = '' }
}

async function send () {
  const body = { text: text.value.trim(), images: images.value.map(({ mediaType, data }) => ({ mediaType, data })) }
  if (!body.text) return
  sending.value = true
  text.value = ''
  images.value = []
  try {
    await api(`/api/chats/${props.chatId}/messages`, { method: 'POST', body })
    atBottom = true
    toBottom()
  } catch (e) {
    text.value = body.text
    fail(e)
  } finally {
    sending.value = false
  }
}

const enter = enterSends(send)

const stop = () => api(`/api/chats/${props.chatId}/stop`, { method: 'POST' }).catch(fail)

async function toImage (file) {
  const bmp = await createImageBitmap(file)
  const scale = Math.min(1, 1568 / Math.max(bmp.width, bmp.height))
  const canvas = document.createElement('canvas')
  canvas.width = Math.round(bmp.width * scale)
  canvas.height = Math.round(bmp.height * scale)
  canvas.getContext('2d').drawImage(bmp, 0, 0, canvas.width, canvas.height)
  const url = canvas.toDataURL('image/jpeg', 0.85)
  return { mediaType: 'image/jpeg', data: url.split(',')[1], preview: url }
}

async function addImages (e) {
  const files = [...e.target.files].slice(0, 4 - images.value.length)
  e.target.value = ''
  try {
    images.value.push(...await Promise.all(files.map(toImage)))
  } catch {
    fail(new Error('Could not read that image'))
  }
}

function dictate () {
  if (listening.value) return recognition?.stop()
  recognition = new SR()
  recognition.lang = navigator.language
  recognition.interimResults = false
  recognition.onresult = e => { text.value = [text.value, ...[...e.results].map(r => r[0].transcript)].filter(Boolean).join(' ') }
  recognition.onerror = e => fail(new Error(`Dictation: ${e.error}`))
  recognition.onend = () => { listening.value = false }
  recognition.start()
  listening.value = true
}

function renameChat () {
  $q.dialog({ title: 'Rename chat', prompt: { model: chat.value.title, type: 'text' }, cancel: true })
    .onOk(title => patch({ title: String(title).slice(0, 200) }))
}

const fork = () => api(`/api/chats/${props.chatId}/fork`, { method: 'POST' }).then(c => go(`#/chat/${c.id}`), fail)

function remove (force) {
  const del = () => api(`/api/chats/${props.chatId}${force ? '?force=1' : ''}`, { method: 'DELETE' })
    .then(() => go('#/'), e => e.status === 409 ? remove(true) : fail(e))
  $q.dialog({
    title: force ? 'Discard uncommitted changes?' : 'Delete chat?',
    message: force
      ? 'The worktree has uncommitted changes. Deleting removes the worktree and discards them. Commits and the branch are kept.'
      : chat.value.ownsWorktree ? 'Removes the chat and its worktree folder. Commits and the branch are kept.' : 'Removes the chat from the list. The transcript stays on disk.',
    cancel: true,
    ok: { label: force ? 'Discard and delete' : 'Delete', color: 'negative', flat: true }
  }).onOk(del)
}
</script>
