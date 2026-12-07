<template>
  <div class="column fit no-wrap">
    <div class="q-pa-md q-pb-sm row q-gutter-sm items-center no-wrap">
      <q-input v-model="search" dense outlined rounded clearable placeholder="Search chats" class="col">
        <template #prepend><q-icon name="search" size="20px" /></template>
      </q-input>
      <q-btn color="primary" icon="edit_square" round unelevated aria-label="New chat" @click="open('#/')" />
    </div>

    <q-list class="col scroll q-pb-sm">
      <q-item v-for="n in NAV" :key="n.hash" clickable dense class="ah-chat-item ah-nav" :active="state.route.name === n.route" @click="open(n.hash)">
        <q-item-section avatar style="min-width: 40px"><q-icon :name="n.icon" size="20px" /></q-item-section>
        <q-item-section class="text-body2 text-weight-medium">{{ n.label }}</q-item-section>
        <q-item-section v-if="n.badge?.()" side><q-badge color="primary" rounded>{{ n.badge() }}</q-badge></q-item-section>
      </q-item>
      <q-separator class="q-my-sm q-mx-md" />
      <template v-for="group in groups" :key="group.label">
        <div class="ah-section-title q-px-md q-pt-sm">{{ group.label }}</div>
        <q-item v-for="c in group.chats" :key="c.id" clickable class="ah-chat-item" :active="state.route.id === c.id" @click="open(`#/chat/${c.id}`)">
          <q-item-section avatar style="min-width: 50px">
            <div class="ah-avatar" :class="{ 'is-watch': WATCH[c.kind] }">
              <q-icon v-if="WATCH[c.kind]" :name="WATCH[c.kind].icon" size="20px" />
              <span v-else>{{ initial(c) }}</span>
              <span v-if="STATUS[c.status]" class="ah-status" :class="{ 'ah-dot is-pulsing': c.status === 'running' }" :style="{ background: STATUS[c.status].color, color: STATUS[c.status].color }">
                <q-tooltip>{{ STATUS[c.status].label }}</q-tooltip>
              </span>
            </div>
          </q-item-section>
          <q-item-section>
            <q-item-label class="row no-wrap items-baseline">
              <span class="col ellipsis text-weight-medium">{{ c.title || 'Untitled' }}</span>
              <span class="text-caption text-muted q-ml-sm">{{ ago(c.updatedAt, true) }}</span>
            </q-item-label>
            <q-item-label caption lines="1" class="text-muted">
              <template v-if="c.status === 'waiting'"><span class="text-warning text-weight-medium">Waiting for you</span> · </template><template v-else-if="c.kind === 'task' && taskOfChat(c.id)"><span class="text-weight-medium" :class="{ 'text-warning': ['ready', 'question'].includes(taskOfChat(c.id).status) }">{{ TASK_STATUS[taskOfChat(c.id).status]?.label }}</span> · </template>{{ c.lastText || meta(c) }}
            </q-item-label>
          </q-item-section>
          <q-item-section v-if="pendingFor(c.id)" side>
            <q-badge color="warning" rounded>{{ pendingFor(c.id) }}</q-badge>
          </q-item-section>
        </q-item>
      </template>
      <div v-if="!groups.length" class="column items-center text-muted q-pa-xl text-center">
        <q-icon name="forum" size="40px" class="q-mb-sm" style="opacity: 0.5" />
        No chats{{ search ? ' match' : ' yet' }}
      </div>
    </q-list>

    <div class="q-px-md q-pt-sm ah-safe-bottom" style="border-top: 1px solid var(--ah-border)">
      <div class="row items-center text-caption text-muted">
        <span class="col">Today's spend</span>
        <span class="text-weight-medium">${{ state.usage.today.toFixed(2) }}</span>
      </div>
    </div>
  </div>
</template>

<script setup>
import { computed, ref } from 'vue'
import { ROLES, TASK_STATUS, WATCH, ago, go, modelLabel, needsYouCount, state, taskOfChat, tasksWaitingCount } from '../store.js'

const NAV = [
  { label: 'Home', icon: 'home', hash: '#/', route: 'home' },
  { label: 'Tasks', icon: 'task_alt', hash: '#/tasks', route: 'tasks', badge: tasksWaitingCount },
  { label: 'Needs you', icon: 'inbox', hash: '#/needs', route: 'needs', badge: needsYouCount },
  { label: 'Team', icon: 'groups', hash: '#/team', route: 'team' }
]

// Today's Brain chat and the watchers stay on top; the Brain's helper chats live on the Team page.
const pinned = c => c.kind === 'brain' ? c.id === state.brain?.day?.brainChatId : !!WATCH[c.kind]

// task chats (tasks.js) that are not finished get their own group
const openTask = c => c.kind === 'task' && !['done', 'closed'].includes(taskOfChat(c.id)?.status || 'closed')

const emit = defineEmits(['picked'])
const search = ref('')

const STATUS = {
  running: { label: 'Working', color: 'var(--q-primary)' },
  waiting: { label: 'Waiting for you', color: 'var(--q-warning)' },
  error: { label: 'Error', color: 'var(--q-negative)' }
}

const initial = c => (c.title || '?').replace(/^[^A-Za-z0-9]+/, '').charAt(0).toUpperCase() || '?'
const meta = c => `${c.repo}${c.worktree ? ' · worktree' : ''} · ${modelLabel(c.model)}`

const groups = computed(() => {
  const q = (search.value || '').toLowerCase()
  const list = q ? state.chats.filter(c => `${c.title} ${c.repo} ${c.lastText || ''}`.toLowerCase().includes(q)) : state.chats
  return [
    { label: 'Pinned', chats: list.filter(pinned) },
    { label: 'Tasks', chats: list.filter(openTask) },
    // earlier Brain sessions (it starts a fresh one for each update) are on the Team page, not here
    { label: 'Chats', chats: list.filter(c => !pinned(c) && !openTask(c) && !ROLES[c.kind] && c.kind !== 'brain') }
  ].filter(g => g.chats.length)
})

const pendingFor = id => state.approvals.filter(a => a.chatId === id).length

function open (hash) {
  go(hash)
  emit('picked')
}
</script>
