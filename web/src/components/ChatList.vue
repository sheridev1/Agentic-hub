<template>
  <div class="column fit no-wrap">
    <div class="ah-brand row items-center no-wrap q-gutter-x-sm cursor-pointer" @click="open('#/')">
      <img src="/icon.svg" alt="" width="28" height="28">
      <div class="text-subtitle1 text-weight-bold">Agent Hub</div>
    </div>

    <nav class="q-pb-sm">
      <q-item v-for="n in NAV" :key="n.hash" clickable dense class="ah-chat-item" :active="state.route.name === n.route" :aria-current="state.route.name === n.route ? 'page' : undefined" @click="open(n.hash)">
        <q-item-section avatar style="min-width: 32px; padding-right: 8px"><q-icon :name="n.icon" size="20px" /></q-item-section>
        <q-item-section class="text-body2 text-weight-medium">{{ n.label }}</q-item-section>
        <q-item-section v-if="n.badge?.()" side><span class="ah-pill is-small is-info">{{ n.badge() }}</span></q-item-section>
      </q-item>
      <q-expansion-item v-model="more" dense dense-toggle label="More" header-class="ah-chat-item text-muted text-body2" expand-icon-class="text-muted">
        <q-item v-for="n in MORE" :key="n.hash" clickable dense class="ah-chat-item" :active="state.route.name === n.route" @click="open(n.hash)">
          <q-item-section avatar style="min-width: 32px; padding-right: 8px"><q-icon :name="n.icon" size="20px" /></q-item-section>
          <q-item-section class="text-body2">{{ n.label }}</q-item-section>
        </q-item>
      </q-expansion-item>
    </nav>

    <div class="q-px-md q-py-sm">
      <button type="button" class="ah-find" @click="findAnything"><q-icon name="search" size="17px" /><span class="col text-left">Search</span><kbd class="ah-kbd">{{ MOD }}K</kbd></button>
    </div>

    <q-list class="col scroll q-pb-sm">
      <template v-for="group in groups" :key="group.label">
        <button type="button" class="ah-side-head" :aria-expanded="!folded[group.label]" @click="fold(group.label)"><span>{{ group.label }}</span><q-icon name="chevron_right" size="14px" :class="{ 'is-open': !folded[group.label] }" /></button>
        <q-item v-for="c in folded[group.label] ? [] : group.chats" :key="c.id" clickable class="ah-chat-item" :active="state.route.id === c.id" @click="open(`#/chat/${c.id}`)">
          <q-item-section style="min-width: 0"><div class="ellipsis" style="max-width: 100%" :title="c.title">{{ name(c) }}</div></q-item-section>
          <q-item-section v-if="mark(c)" side><span class="ah-dot" role="img" :aria-label="mark(c).label" :style="{ color: mark(c).color }"><q-tooltip>{{ mark(c).label }}</q-tooltip></span></q-item-section>
          <q-item-section v-if="pendingFor(c.id)" side>
            <span class="ah-pill is-small is-warn">{{ pendingFor(c.id) }}</span>
          </q-item-section>
        </q-item>
      </template>
      <div v-if="!groups.length" class="column items-center text-muted q-pa-xl text-center">
        <q-icon name="forum" size="40px" class="q-mb-sm" style="opacity: 0.5" />
        No conversations yet
      </div>
    </q-list>

    <div class="q-px-md q-pt-sm ah-safe-bottom" >
      <div class="row items-center text-caption text-muted">
        <span class="col">AI cost today</span>
        <span class="text-weight-medium">${{ state.usage.today.toFixed(2) }}</span>
      </div>
    </div>
  </div>
</template>

<script setup>
import { computed, reactive, ref } from 'vue'
import { ROLES, WATCH, go, needsYouCount, niceTitle, state, taskOfChat, taskPill } from '../store.js'

const NAV = [
  { label: 'Home', icon: 'home', hash: '#/', route: 'home' },
  { label: 'Inbox', icon: 'inbox', hash: '#/needs', route: 'needs', badge: needsYouCount },
  { label: 'Work', icon: 'task_alt', hash: '#/tasks', route: 'tasks' },
  { label: 'Tickets', icon: 'confirmation_number', hash: '#/tickets', route: 'tickets' },
  { label: 'Office', icon: 'apartment', hash: '#/office', route: 'office' }
]
const MORE = [
  { label: 'Automation', icon: 'settings_suggest', hash: '#/team', route: 'team' },
  { label: 'Connections', icon: 'power', hash: '#/mcp', route: 'mcp' },
  { label: 'Permission requests', icon: 'verified_user', hash: '#/approvals', route: 'approvals' },
  { label: 'Activity log', icon: 'receipt_long', hash: '#/audit', route: 'audit' }
]
const more = ref(MORE.some(n => n.route === state.route.name))

// Today's Brain chat and the watchers stay on top; the Brain's helper chats live on the Team page.
const pinned = c => c.kind === 'brain' ? c.id === state.brain?.day?.brainChatId : !!WATCH[c.kind]

// task chats (tasks.js) that are not finished get their own group
const openTask = c => c.kind === 'task' && !['done', 'closed'].includes(taskOfChat(c.id)?.status || 'closed')

const emit = defineEmits(['picked'])
const MOD = /Mac|iPhone|iPad/.test(navigator.platform) ? '⌘' : 'Ctrl '
const findAnything = () => window.dispatchEvent(new Event('ah-find'))
// a folded group stays folded in this browser
const folded = reactive(JSON.parse(localStorage.getItem('ah-folded') || '{}'))
function fold (label) { folded[label] = !folded[label]; localStorage.setItem('ah-folded', JSON.stringify(folded)) }

const STATUS = {
  running: { label: 'Working', color: 'var(--q-primary)' },
  waiting: { label: 'Waiting for you', color: 'var(--q-warning)' },
  error: { label: 'Error', color: 'var(--q-negative)' }
}

const name = c => WATCH[c.kind]?.label || niceTitle(c.title).text || 'Untitled'
function mark (c) {
  if (STATUS[c.status]) return STATUS[c.status]
  const t = c.kind === 'task' && taskOfChat(c.id)
  if (!t || !['ready', 'question', 'blocked', 'failed'].includes(t.status) || t.held) return null
  return { label: taskPill(t).label, color: ['blocked', 'failed'].includes(t.status) ? 'var(--q-negative)' : 'var(--q-warning)' }
}

const groups = computed(() => {
  const list = state.chats
  return [
    { label: 'Alerts and planner', chats: list.filter(pinned) },
    { label: 'Open work', chats: list.filter(openTask) },
    // earlier Brain sessions (it starts a fresh one for each update) are on the Team page, not here
    { label: 'Recent', chats: list.filter(c => !pinned(c) && !openTask(c) && !ROLES[c.kind] && c.kind !== 'brain') }
  ].filter(g => g.chats.length)
})

const pendingFor = id => state.approvals.filter(a => a.chatId === id).length

function open (hash) {
  go(hash)
  emit('picked')
}
</script>

<style scoped>
.ah-brand { padding: 14px 18px; }
.ah-find { display: flex; align-items: center; gap: 8px; width: 100%; min-height: 34px; padding: 0 8px 0 10px; border: 0; border-radius: 9px; background: color-mix(in srgb, var(--ah-ink) 6%, transparent); color: var(--ah-muted); font: inherit; font-size: 14px; cursor: pointer; }
.ah-find:hover { background: color-mix(in srgb, var(--ah-ink) 9%, transparent); }
.ah-side-head { display: flex; align-items: center; justify-content: space-between; width: calc(100% - 16px); margin: 10px 8px 2px; min-height: 26px; padding: 0 10px; border: 0; border-radius: 7px; background: none; color: var(--ah-muted); font: inherit; font-size: 12px; font-weight: 600; cursor: pointer; }
.ah-side-head:hover { color: var(--ah-ink); }
.ah-side-head .q-icon.is-open { transform: rotate(90deg); }
.ah-find:focus-visible, .ah-side-head:focus-visible { outline: 2px solid var(--ah-link); outline-offset: 1px; }
</style>
