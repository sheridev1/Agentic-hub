<template>
  <!-- L: the chat list stays put with its own scroll; only the page scrolls -->
  <q-layout view="hHh LpR fFf">
    <template v-if="state.authed">
      <q-header class="ah-header">
        <q-toolbar style="min-height: 56px">
          <q-btn flat round dense icon="menu" aria-label="Chats" @click="drawer = !drawer" />
          <q-btn v-if="state.route.name !== 'home'" flat round dense icon="home" aria-label="Home" class="q-ml-xs" @click="go('#/')"><q-tooltip>Home</q-tooltip></q-btn>
          <q-toolbar-title class="row items-center no-wrap q-gutter-x-sm cursor-pointer" style="min-width: 0" @click="go('#/')">
            <img v-if="state.route.name === 'home'" src="/icon.svg" alt="" width="26" height="26" style="border-radius: 7px">
            <div class="column no-wrap" style="min-width: 0; line-height: 1.2">
              <div class="text-subtitle1 text-weight-bold ellipsis">{{ title }}</div>
              <div v-if="subtitle" class="text-caption text-muted ellipsis">{{ subtitle }}</div>
            </div>
          </q-toolbar-title>
          <span v-if="!state.connected" class="ah-pill is-error q-mr-sm"><q-icon name="cloud_off" size="14px" />Reconnecting</span>
          <q-btn flat round dense icon="dashboard" aria-label="Tickets dashboard" @click="go('#/tickets')"><q-tooltip>Tickets</q-tooltip></q-btn>
          <q-btn flat round dense icon="task_alt" aria-label="Tasks" @click="go('#/tasks')">
            <q-badge v-if="waitingTasks" color="warning" floating rounded>{{ waitingTasks }}</q-badge>
            <q-tooltip>Tasks</q-tooltip>
          </q-btn>
          <q-btn v-if="state.brain?.enabled" flat round dense icon="inbox" aria-label="Needs you" @click="go('#/needs')">
            <q-badge v-if="needs" color="primary" floating rounded>{{ needs }}</q-badge>
            <q-tooltip>Needs you</q-tooltip>
          </q-btn>
          <q-btn flat round dense icon="notifications_none" aria-label="Approvals" @click="go('#/approvals')">
            <q-badge v-if="state.approvals.length" color="negative" floating rounded>{{ state.approvals.length }}</q-badge>
          </q-btn>
          <q-btn flat round dense icon="more_vert" aria-label="Menu">
            <q-menu auto-close>
              <q-list style="min-width: 220px">
                <q-item clickable @click="turnOnPush"><q-item-section avatar><q-icon name="notifications" /></q-item-section><q-item-section>Enable notifications</q-item-section></q-item>
                <q-item clickable @click="testPush"><q-item-section avatar><q-icon name="campaign" /></q-item-section><q-item-section>Send test notification</q-item-section></q-item>
                <q-item clickable @click="go('#/tickets')"><q-item-section avatar><q-icon name="dashboard" /></q-item-section><q-item-section>Tickets</q-item-section></q-item>
                <q-item clickable @click="go('#/tasks')"><q-item-section avatar><q-icon name="task_alt" /></q-item-section><q-item-section>Tasks</q-item-section></q-item>
                <q-item clickable @click="go('#/team')"><q-item-section avatar><q-icon name="groups" /></q-item-section><q-item-section>Team</q-item-section></q-item>
                <q-item clickable @click="go('#/mcp')"><q-item-section avatar><q-icon name="power" /></q-item-section><q-item-section>MCP servers</q-item-section></q-item>
                <q-item clickable @click="go('#/audit')"><q-item-section avatar><q-icon name="receipt_long" /></q-item-section><q-item-section>Audit log</q-item-section></q-item>
                <q-separator />
                <q-item clickable @click="logout"><q-item-section avatar><q-icon name="logout" /></q-item-section><q-item-section>Sign out</q-item-section></q-item>
              </q-list>
            </q-menu>
          </q-btn>
        </q-toolbar>
      </q-header>

      <q-drawer v-model="drawer" show-if-above bordered :width="320">
        <chat-list @picked="drawer = $q.screen.gt.sm" />
      </q-drawer>

      <q-page-container>
        <chat-view v-if="state.route.name === 'chat'" :key="state.route.id" :chat-id="state.route.id" />
        <approvals-page v-else-if="state.route.name === 'approvals'" />
        <needs-you-page v-else-if="state.route.name === 'needs'" />
        <team-page v-else-if="state.route.name === 'team'" />
        <audit-page v-else-if="state.route.name === 'audit'" />
        <mcp-page v-else-if="state.route.name === 'mcp'" />
        <tasks-page v-else-if="state.route.name === 'tasks'" />
        <tickets-page v-else-if="state.route.name === 'tickets'" />
        <home-page v-else />
      </q-page-container>
    </template>

    <q-page-container v-else-if="state.authed === false">
      <login-page />
    </q-page-container>
  </q-layout>
</template>

<script setup>
import { useQuasar } from 'quasar'
import { computed, ref } from 'vue'
import ApprovalsPage from './components/ApprovalsPage.vue'
import AuditPage from './components/AuditPage.vue'
import McpPage from './components/McpPage.vue'
import ChatList from './components/ChatList.vue'
import ChatView from './components/ChatView.vue'
import HomePage from './components/HomePage.vue'
import LoginPage from './components/LoginPage.vue'
import NeedsYouPage from './components/NeedsYouPage.vue'
import TasksPage from './components/TasksPage.vue'
import TeamPage from './components/TeamPage.vue'
import TicketsPage from './components/TicketsPage.vue'
import { ROLES, WATCH, api, chatById, connect, enablePush, go, modelLabel, needsYouCount, refresh, state, tasksWaitingCount } from './store.js'

const $q = useQuasar()
const drawer = ref(false)
const needs = computed(needsYouCount)
const waitingTasks = computed(tasksWaitingCount)

const title = computed(() => ({
  chat: chatById(state.route.id)?.title || 'Chat',
  approvals: 'Approvals',
  needs: 'Needs you',
  team: 'Team',
  audit: 'Audit log',
  mcp: 'MCP servers',
  tasks: 'Tasks',
  tickets: 'Tickets'
})[state.route.name] || 'Agent Hub')

const STATUS = { running: 'Working…', waiting: 'Waiting for you', error: 'Error', idle: '' }
const subtitle = computed(() => {
  if (state.route.name === 'approvals') return state.approvals.length ? `${state.approvals.length} waiting for you` : ''
  const c = state.route.name === 'chat' && chatById(state.route.id)
  if (!c) return ''
  return [STATUS[c.status], WATCH[c.kind]?.label || ROLES[c.kind] || (c.kind === 'task' ? 'Task' : c.repo), modelLabel(c.model)].filter(Boolean).join(' · ')
})

refresh().then(connect, () => {})

async function turnOnPush () {
  try {
    await enablePush()
    $q.notify({ type: 'positive', message: 'Notifications enabled' })
  } catch (e) {
    $q.notify({ type: 'negative', message: e.message })
  }
}

const testPush = () => api('/api/push/test', { method: 'POST' }).catch(e => $q.notify({ type: 'negative', message: e.message }))

async function logout () {
  await api('/api/logout', { method: 'POST' }).catch(() => {})
  location.reload()
}
</script>
