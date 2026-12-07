<template>
  <q-page class="ah-page" style="max-width: 960px">
    <div class="ah-page-head row items-start no-wrap q-gutter-x-sm">
      <div class="col">
        <div class="text-h6 text-weight-bold">MCP servers</div>
        <div class="text-body2 text-muted">The tools every running session is connected to, like <code>/mcp</code> in a terminal. Reconnect a server that dropped, or restart one that misbehaves.</div>
      </div>
      <q-btn flat dense no-caps size="sm" class="ah-ghost" icon="refresh" label="Check again" :loading="loading" @click="load" />
    </div>

    <q-skeleton v-if="!data" type="rect" height="200px" animation="wave" />
    <template v-else>
      <div class="ah-card q-pa-md text-body2 q-mb-lg">
        <template v-if="data.sessions.length">
          <b>{{ data.sessions.length }} {{ data.sessions.length === 1 ? 'session' : 'sessions' }} running:</b>
          <span v-for="(s, i) in data.sessions" :key="s.chatId"><a :href="`#/chat/${s.chatId}`">{{ s.title || 'chat' }}</a><span v-if="s.busy" class="text-muted"> (working)</span><span v-if="i < data.sessions.length - 1">, </span></span>
        </template>
        <template v-else>No session is running, so nothing is connected right now. Every server starts with the next message in any chat. The list below is what the latest session had.</template>
      </div>

      <section v-for="g in groups" :key="g.key" class="q-mb-lg">
        <div class="ah-section-title">{{ g.label }} <span class="ah-chip q-ml-xs">{{ g.items.length }}</span></div>
        <div v-if="g.note" class="text-caption text-muted q-mb-sm q-mx-xs">{{ g.note }}</div>
        <div class="ah-card ah-list">
          <div v-for="s in g.items" :key="s.name" class="ah-row column no-wrap">
            <div class="row no-wrap items-start q-gutter-x-sm">
              <span class="ah-led" :class="led(s)" />
              <div class="col" style="min-width: 0">
                <div class="text-body2 text-weight-medium" style="overflow-wrap: anywhere">{{ s.name }}</div>
                <div class="text-caption" :class="down(s).length ? 'text-negative' : 'text-muted'">{{ line(s) }}</div>
                <div v-if="firstError(s)" class="text-caption text-muted" style="overflow-wrap: anywhere">{{ firstError(s) }}</div>
                <div v-if="s.sessions.some(x => x.status === 'needs-auth')" class="text-caption">It needs a sign-in: run <code>/mcp</code> once in a Claude Code terminal, then reconnect here.</div>
              </div>
              <template v-if="s.sessions.length">
                <q-btn v-if="down(s).length" unelevated dense no-caps size="sm" color="primary" label="Reconnect" :loading="busy === s.name" @click="reconnect(s, false)" />
                <q-btn v-else flat dense no-caps size="sm" color="primary" label="Restart" :loading="busy === s.name" @click="reconnect(s, true)">
                  <q-tooltip>Restart it in every idle session. Sessions that are working right now are left alone.</q-tooltip>
                </q-btn>
                <q-btn flat round dense size="sm" :icon="open[s.name] ? 'expand_less' : 'expand_more'" :aria-label="`Sessions using ${s.name}`" @click="open[s.name] = !open[s.name]" />
              </template>
            </div>
            <div v-if="open[s.name]" class="q-mt-sm q-pl-md column q-gutter-y-xs">
              <div v-for="x in s.sessions" :key="x.chatId" class="row no-wrap items-center q-gutter-x-sm text-caption">
                <span class="ah-led" :class="x.status === 'connected' ? 'is-ok' : x.status === 'failed' ? 'is-bad' : 'is-warn'" />
                <a class="col ellipsis" :href="`#/chat/${x.chatId}`">{{ x.title || 'chat' }}</a>
                <span class="text-muted">{{ x.status }}<template v-if="x.busy"> · working</template></span>
                <q-btn flat dense no-caps size="sm" color="primary" :label="x.status === 'connected' ? 'Restart' : 'Reconnect'" :loading="busy === `${s.name}:${x.chatId}`" @click="reconnectOne(s, x)" />
              </div>
            </div>
          </div>
        </div>
      </section>
    </template>
  </q-page>
</template>

<script setup>
import { useQuasar } from 'quasar'
import { computed, reactive, ref } from 'vue'
import { api } from '../store.js'

const $q = useQuasar()
const data = ref(null)
const loading = ref(false)
const busy = ref('')
const open = reactive({})

const down = s => s.sessions.filter(x => x.status === 'failed' || x.status === 'needs-auth' || x.status === 'pending')
const firstError = s => s.sessions.find(x => x.error)?.error
const led = s => {
  if (!s.sessions.length) return ''
  if (s.sessions.some(x => x.status === 'failed')) return 'is-bad'
  return down(s).length ? 'is-warn' : 'is-ok'
}
const line = s => {
  const n = s.sessions.length
  if (!n) return 'not running'
  const ok = s.sessions.filter(x => x.status === 'connected').length
  if (ok === n) return n === 1 ? 'connected' : `connected in all ${n} sessions`
  const statuses = [...new Set(down(s).map(x => x.status))].join(', ')
  return `${statuses} in ${n - ok} of ${n} ${n === 1 ? 'session' : 'sessions'}`
}

// Local servers first; claude.ai connectors that were never signed in go last, folded into their own group
const groups = computed(() => {
  const all = data.value?.servers || []
  const unsigned = s => s.connector && s.sessions.length && s.sessions.every(x => x.status === 'needs-auth')
  return [
    { key: 'local', label: 'Local servers', items: all.filter(s => !s.connector) },
    { key: 'connectors', label: 'claude.ai connectors', items: all.filter(s => s.connector && !unsigned(s)) },
    { key: 'unsigned', label: 'Connectors not signed in', note: 'Never signed in on this account. Sign in from claude.ai or with /mcp in a terminal if you need one.', items: all.filter(unsigned) }
  ].filter(g => g.items.length)
})

async function load () {
  loading.value = true
  try { data.value = await api('/api/mcp') } catch (e) { $q.notify({ type: 'negative', message: e.message }) } finally { loading.value = false }
}

const summary = (name, results) => {
  const failed = results.filter(r => r.status !== 'connected')
  const skipped = results.filter(r => r.skipped)
  if (!failed.length) return { type: 'positive', message: `${name} connected${skipped.length ? `; ${skipped.length} working ${skipped.length === 1 ? 'session was' : 'sessions were'} left alone` : ''}` }
  return { type: 'warning', message: `${name}: ${failed.map(r => `${r.title || 'chat'} ${r.status}${r.error ? ` (${r.error})` : ''}`).join('; ')}` }
}

async function reconnect (s, restart) {
  busy.value = s.name
  try { $q.notify(summary(s.name, await api('/api/mcp/reconnect', { method: 'POST', body: { name: s.name, restart } }))) } catch (e) { $q.notify({ type: 'negative', message: e.message }) }
  busy.value = ''
  load()
}

async function reconnectOne (s, x) {
  busy.value = `${s.name}:${x.chatId}`
  try { $q.notify(summary(s.name, await api('/api/mcp/reconnect', { method: 'POST', body: { name: s.name, chatId: x.chatId, restart: true } }))) } catch (e) { $q.notify({ type: 'negative', message: e.message }) }
  busy.value = ''
  load()
}

load()
</script>
