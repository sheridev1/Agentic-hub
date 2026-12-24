<template>
  <!-- one person's message and the reply drafted for it: read, edit in place, send -->
  <article class="ah-reply">
    <header class="row items-center no-wrap q-gutter-x-sm">
      <div class="ah-avatar" :style="tint(a.from)" aria-hidden="true">{{ initials }}</div>
      <div class="col" style="min-width: 0">
        <div class="text-body2 text-weight-bold ellipsis">{{ a.from }}</div>
        <div class="text-caption text-muted ellipsis">{{ where }} · {{ ago(at) }}</div>
      </div>
      <q-btn v-if="meeting" unelevated dense no-caps color="primary" icon="videocam" label="Join meeting" class="q-px-sm" :href="meeting" target="_blank" rel="noopener" />
      <a v-if="a.url" :href="a.url" target="_blank" rel="noopener" class="text-caption">{{ a.jira ? 'Open in Jira' : 'Open in Chat' }}</a>
    </header>
    <div class="ah-said">{{ plain(a.text) }}</div>
    <details v-if="task.result.answer" class="text-body2">
      <summary>Why this reply</summary>
      <div class="ah-found">{{ plain(task.result.answer) }}</div>
    </details>
    <q-input v-model="text" type="textarea" autogrow outlined dense :label="`Your reply to ${a.from}`" :input-style="{ maxHeight: '40vh' }" />
    <div class="row items-center q-gutter-sm">
      <q-btn unelevated no-caps color="primary" icon="send" label="Send reply" :disable="!text.trim() || !!task.acting" @click="send" />
      <q-btn v-if="task.chatId" flat no-caps class="ah-ghost" label="Ask for changes" @click="go(`#/chat/${task.chatId}`)" />
      <q-space />
      <q-btn flat no-caps class="ah-ghost" label="No reply needed" @click="skip" />
    </div>
  </article>
</template>

<script setup>
import { useQuasar } from 'quasar'
import { computed, ref, watch } from 'vue'
import { ago, api, go, held, plain, replyText, tint } from '../store.js'

const props = defineProps({ task: { type: Object, required: true } })
const $q = useQuasar()
const a = computed(() => props.task.ask)
const text = ref(replyText[props.task.id] ?? props.task.result.reply)
watch(text, v => { if (v === props.task.result?.reply) delete replyText[props.task.id]; else replyText[props.task.id] = v })
// a rewritten draft replaces the text, unless the user has edited it
watch(() => props.task.result?.reply, (now, before) => { if (now && text.value === before) text.value = now })
const at = computed(() => Date.parse(a.value.lastAt || a.value.at) || props.task.createdAt)
const initials = computed(() => a.value.from.split(/\s+/).map(x => x[0]).slice(0, 2).join('').toUpperCase())
// a Meet link they sent (a call that has ended is not one to join)
const meeting = computed(() => /call has ended/.test(a.value.text) ? '' : a.value.text.match(/https:\/\/meet\.google\.com\/[a-z-]+/)?.[0] || '')
const where = computed(() => a.value.jira ? `Comment on ${a.value.jira.key}` : a.value.dm ? 'Direct message' : a.value.spaceName || 'Google Chat')

// Send and close wait a few seconds, so a slip can be taken back. Nothing has left Agent Hub until the time is up.
const WAIT = 6000
function soon (message, path, body, done) {
  const id = props.task.id
  held[id] = 'waiting'
  const timer = setTimeout(async () => {
    held[id] = 'going'
    try {
      await api(`/api/tasks/${id}/${path}`, { method: 'POST', body })
      delete replyText[id]
      $q.notify({ type: 'positive', message: done })
      setTimeout(() => { delete held[id] }, 3000) // by then the list has the new state
    } catch (e) {
      delete held[id]
      $q.notify({ type: 'negative', message: `${e.message} It is back in your inbox.`, timeout: 8000 })
    }
  }, WAIT)
  $q.notify({ message, timeout: WAIT - 300, progress: true, position: 'bottom', classes: 'ah-undo', actions: [{ label: 'Undo', noCaps: true, handler: () => { if (held[id] !== 'waiting') return; clearTimeout(timer); delete held[id] } }] })
}
const send = () => soon(`Sending to ${a.value.from}…`, 'chat-reply', { text: text.value.trim() }, `Sent to ${a.value.from}`)
const skip = () => soon('Closing without a reply…', 'complete', undefined, 'Closed without a reply')
</script>

<style scoped>
.ah-reply { display: flex; flex-direction: column; gap: 16px; max-width: 720px; }
.ah-said { white-space: pre-wrap; overflow-wrap: anywhere; font-size: 15px; line-height: 1.55; max-height: 40vh; overflow: auto; padding: 12px 16px; border-radius: 4px 14px 14px 14px; background: var(--ah-surface); }
.ah-found { white-space: pre-wrap; overflow-wrap: anywhere; color: var(--ah-muted); padding-top: 6px; }
summary { cursor: pointer; color: var(--ah-link); }
</style>
