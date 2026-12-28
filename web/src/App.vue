<template>
  <!-- the sidebar runs full height beside the header; only the page scrolls -->
  <q-layout view="lHh LpR fFf">
    <template v-if="state.authed">
      <q-header class="ah-header" :class="{ 'is-chat': state.route.name === 'chat' }">
        <q-toolbar style="min-height: 56px">
          <q-btn v-if="$q.screen.lt.md || !drawer" flat round dense icon="menu" aria-label="Open the menu" @click="drawer = !drawer" />
          <q-toolbar-title class="column no-wrap" style="min-width: 0; line-height: 1.25">
            <div class="text-subtitle1 text-weight-bold ellipsis"><template v-if="state.route.name === 'chat' || $q.screen.lt.md">{{ title }}</template></div>
            <div v-if="subtitle" class="text-caption text-muted ellipsis">{{ subtitle }}</div>
          </q-toolbar-title>
          <span v-if="!state.connected" class="ah-pill is-error q-mr-sm"><q-icon name="cloud_off" size="14px" />Reconnecting</span>
          <div id="ah-head-actions" class="row items-center no-wrap q-gutter-x-xs" />
          <builder-switch v-if="state.route.name !== 'chat' || $q.screen.gt.sm" />
          <q-btn v-if="state.approvals.length" unelevated no-caps dense color="primary" class="q-px-sm q-mr-xs" :label="`${state.approvals.length} to approve`" @click="go('#/approvals')" />
          <q-btn flat round dense icon="account_circle" aria-label="Account and settings">
            <q-menu>
              <q-list style="min-width: 260px">
                <div class="q-px-md q-pt-sm text-caption text-muted">Appearance</div>
                <div class="ah-tabs q-mx-sm q-my-sm" role="group" aria-label="Appearance">
                  <button v-for="x in LOOKS" :key="x.v" type="button" :class="{ 'is-on': mode === x.v }" :aria-pressed="mode === x.v" @click="pickLook(x.v)">{{ x.label }}</button>
                </div>
                <q-separator class="q-my-xs" />
                <q-item v-close-popup clickable @click="turnOnPush"><q-item-section>Turn on notifications</q-item-section></q-item>
                <q-item v-close-popup clickable @click="testPush"><q-item-section>Send a test notification</q-item-section></q-item>
                <q-separator />
                <q-item clickable @click="logout"><q-item-section>Sign out</q-item-section></q-item>
              </q-list>
            </q-menu>
          </q-btn>
        </q-toolbar>
      </q-header>

      <q-drawer v-model="drawer" show-if-above :width="268">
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
        <office-page v-else-if="state.route.name === 'office'" />
        <home-page v-else />
      </q-page-container>
    </template>

    <command-palette v-if="state.authed" />
    <q-page-container v-if="state.authed === false">
      <login-page />
    </q-page-container>
  </q-layout>
</template>

<script setup>
import { useQuasar } from 'quasar'
import { computed, defineAsyncComponent, ref } from 'vue'
import ApprovalsPage from './components/ApprovalsPage.vue'
import AuditPage from './components/AuditPage.vue'
import McpPage from './components/McpPage.vue'
import BuilderSwitch from './components/BuilderSwitch.vue'
import CommandPalette from './components/CommandPalette.vue'
import ChatList from './components/ChatList.vue'
import ChatView from './components/ChatView.vue'
import HomePage from './components/HomePage.vue'
import LoginPage from './components/LoginPage.vue'
import NeedsYouPage from './components/NeedsYouPage.vue'
import TasksPage from './components/TasksPage.vue'
import TeamPage from './components/TeamPage.vue'
import TicketsPage from './components/TicketsPage.vue'
import { icons } from './icons.js'
import { ROLES, WATCH, api, chatById, connect, enablePush, go, look, niceTitle, refresh, setLook, state, taskOfChat, taskTitle } from './store.js'

const $q = useQuasar()
// the 3D library is big, so it loads only when the office is opened
const OfficePage = defineAsyncComponent(() => import('./components/OfficePage.vue'))
// one line-icon style everywhere (icons.js); a name it does not have falls back to the outlined Material font
$q.iconMapFn = name => icons[name] ? { icon: icons[name] } : /^[a-z][a-z0-9_]*$/.test(name) && name !== 'none' ? { icon: `o_${name}` } : undefined
const drawer = ref(false)
const LOOKS = [{ v: 'auto', label: 'Automatic' }, { v: 'light', label: 'Light' }, { v: 'dark', label: 'Dark' }]
const mode = ref({ true: 'dark', false: 'light' }[look()] || 'auto')
function pickLook (v) { mode.value = v; setLook($q, v) }

const title = computed(() => ({
  chat: (chatById(state.route.id)?.kind === 'task' && taskOfChat(state.route.id) ? taskTitle(taskOfChat(state.route.id)) : niceTitle(chatById(state.route.id)?.title || 'Chat')).text,
  approvals: 'Permission requests',
  needs: 'Inbox',
  team: 'Automation',
  audit: 'Activity log',
  mcp: 'Connections',
  tasks: 'Work',
  tickets: 'Tickets',
  office: 'Office'
})[state.route.name] || 'Home')

const STATUS = { running: 'Working…', waiting: 'Waiting for you', error: 'Error', idle: '' }
const subtitle = computed(() => {
  if (state.route.name === 'approvals') return state.approvals.length ? `${state.approvals.length} waiting for you` : ''
  const c = state.route.name === 'chat' && chatById(state.route.id)
  if (!c) return ''
  return [niceTitle(c.title).key, STATUS[c.status], WATCH[c.kind]?.label || ROLES[c.kind] || (c.kind === 'task' ? 'Task' : c.kind === 'ask' ? 'Question' : c.repo)].filter(Boolean).join(' · ')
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
