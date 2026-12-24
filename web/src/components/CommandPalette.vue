<template>
  <!-- find anything: pages, people, tasks, tickets and conversations, from anywhere with Cmd+K or Ctrl+K -->
  <q-dialog v-model="open" position="top" @hide="q = ''">
    <q-card class="ah-pal" role="search">
      <div class="ah-pal-in"><q-icon name="search" size="20px" class="text-muted" />
        <input ref="box" v-model="q" type="text" placeholder="Search people, tasks, tickets and pages" aria-label="Search everything" role="combobox" aria-expanded="true" aria-controls="ah-pal-list" :aria-activedescendant="hits.length ? `ah-pal-${at}` : undefined" autocomplete="off" @keydown.down.prevent="move(1)" @keydown.up.prevent="move(-1)" @keydown.enter.prevent="pick(hits[at])">
        <kbd class="ah-kbd">esc</kbd>
      </div>
      <div id="ah-pal-list" class="ah-pal-list" role="listbox">
        <template v-for="(h, i) in hits" :key="h.id">
          <div v-if="h.group !== hits[i - 1]?.group" class="ah-pal-group" role="presentation">{{ h.group }}</div>
          <button :id="`ah-pal-${i}`" type="button" role="option" tabindex="-1" :aria-selected="i === at" :class="{ 'is-at': i === at }" @mousemove="at = i" @click="pick(h)">
            <q-icon :name="h.icon" size="18px" /><span class="ah-pal-text">{{ h.text }}</span><span class="ah-ref">{{ h.note }}</span>
          </button>
        </template>
        <div v-if="!hits.length" class="ah-empty"><b>Nothing found</b>Try a name, a ticket number or fewer words.</div>
      </div>
    </q-card>
  </q-dialog>
</template>

<script setup>
import { computed, nextTick, onMounted, onUnmounted, ref, watch } from 'vue'
import { ROLES, WATCH, go, niceTitle, plain, repliesToSend, state, taskOfChat, taskPill, taskTitle } from '../store.js'

const open = ref(false)
const q = ref('')
const at = ref(0)
const box = ref(null)

const PAGES = [
  ['Home', 'home', '#/', 'start ask new'], ['Inbox', 'inbox', '#/needs', 'replies messages'], ['Work', 'task_alt', '#/tasks', 'tasks review'], ['Tickets', 'confirmation_number', '#/tickets', 'jira'],
  ['Automation', 'settings_suggest', '#/team', 'planner'], ['Connections', 'power', '#/mcp', 'mcp servers'], ['Permission requests', 'verified_user', '#/approvals', 'approve'], ['Activity log', 'receipt_long', '#/audit', 'history']
].map(([text, icon, hash, more]) => ({ id: hash, group: 'Go to', text, icon, hash, more }))

const all = computed(() => {
  if (!open.value) return []
  const tasks = (state.tasks?.tasks || []).filter(t => t.kind !== 'ask' && t.chatId)
  return [
    ...PAGES,
    ...repliesToSend().map(t => ({ id: `r${t.id}`, group: 'Messages', icon: 'person', text: `${t.ask.from}: ${plain(t.ask.text)}`, hash: `#/needs/${t.id}`, note: '' })),
    ...tasks.map(t => ({ id: `t${t.id}`, group: 'Tasks', icon: 'task_alt', text: taskTitle(t).text, note: [taskTitle(t).key, taskPill(t).label].filter(Boolean).join(' · '), more: `${t.title} ${t.pr || ''}`, hash: `#/chat/${t.chatId}` })),
    ...state.chats.filter(c => !ROLES[c.kind] && !WATCH[c.kind] && !(c.kind === 'task' && taskOfChat(c.id))).map(c => ({ id: `c${c.id}`, group: 'Conversations', icon: 'chat_bubble_outline', text: niceTitle(c.title).text || 'Untitled', note: niceTitle(c.title).key, more: `${c.title} ${c.lastText || ''}`, hash: `#/chat/${c.id}` }))
  ]
})
// every word must be there; at most a few per group, so one long list does not hide the others
const hits = computed(() => {
  const words = q.value.toLowerCase().split(/\s+/).filter(Boolean)
  const n = {}
  return all.value.filter(h => {
    const s = `${h.text} ${h.note || ''} ${h.more || ''}`.toLowerCase()
    if (!words.every(w => s.includes(w))) return false
    n[h.group] = (n[h.group] || 0) + 1
    return n[h.group] <= (words.length ? 8 : h.group === 'Go to' ? 4 : 3)
  })
})
watch(q, () => { at.value = 0 })
function move (d) {
  if (!hits.value.length) return
  at.value = (at.value + d + hits.value.length) % hits.value.length
  nextTick(() => document.getElementById(`ah-pal-${at.value}`)?.scrollIntoView({ block: 'nearest' }))
}
function pick (h) { if (h) { open.value = false; go(h.hash) } }
function show () { open.value = true; at.value = 0; setTimeout(() => box.value?.focus(), 60) }
const key = e => { if ((e.metaKey || e.ctrlKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 'k') { e.preventDefault(); open.value ? open.value = false : show() } }
onMounted(() => { window.addEventListener('keydown', key); window.addEventListener('ah-find', show) })
onUnmounted(() => { window.removeEventListener('keydown', key); window.removeEventListener('ah-find', show) })
</script>

<style scoped>
.ah-pal { width: 100%; max-width: 620px !important; margin-top: min(12vh, 96px); border-radius: 16px !important; overflow: hidden; }
.ah-pal-in { display: flex; align-items: center; gap: 12px; padding: 0 16px; border-bottom: 0.5px solid var(--ah-border); }
.ah-pal-in input { flex: 1; min-width: 0; height: 54px; border: 0; outline: 0; background: none; color: inherit; font: inherit; font-size: 17px; }
.ah-pal-in input::placeholder { color: var(--ah-muted); }
.ah-pal-list { max-height: min(56vh, 460px); overflow-y: auto; padding: 6px; }
.ah-pal-group { padding: 10px 10px 4px; font-size: 12px; font-weight: 600; color: var(--ah-muted); }
.ah-pal-list button { display: flex; align-items: center; gap: 10px; width: 100%; min-height: 38px; padding: 0 10px; border: 0; border-radius: 9px; background: none; color: inherit; font: inherit; font-size: 14px; text-align: left; cursor: pointer; }
.ah-pal-list button .q-icon { flex: none; color: var(--ah-link); }
.ah-pal-list button.is-at { background: var(--q-primary); color: #fff; }
.ah-pal-list button.is-at .q-icon, .ah-pal-list button.is-at .ah-ref { color: #fff; }
.ah-pal-text { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
</style>
