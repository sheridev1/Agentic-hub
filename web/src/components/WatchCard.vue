<template>
  <!-- compact: slim bar at the top of the watcher's chat -->
  <div v-if="w && compact" class="ah-toolbar row items-center no-wrap q-px-md q-py-xs q-gutter-x-sm">
    <span class="ah-pill" :class="pill.cls"><span class="ah-dot" :class="{ 'is-pulsing': w.enabled && !w.lastError }" />{{ pill.label }}</span>
    <div class="col text-caption text-muted ellipsis">{{ w.lastError || line }}</div>
    <q-btn v-if="w.notice && !w.lastError" flat round dense size="sm" icon="warning_amber" color="warning" aria-label="Limited access">
      <q-menu anchor="bottom right" self="top right" style="max-width: min(92vw, 380px)"><div class="q-pa-md text-caption">{{ w.notice }}</div></q-menu>
    </q-btn>
    <q-btn v-if="w.prs.length" flat dense no-caps size="sm" :label="`${w.prs.length} PR${w.prs.length === 1 ? '' : 's'}`" icon-right="expand_more">
      <q-menu anchor="bottom right" self="top right" style="max-width: min(92vw, 420px)">
        <q-list dense padding>
          <q-item v-for="p in w.prs" :key="p.id" clickable tag="a" :href="p.url" target="_blank" rel="noopener">
            <q-item-section side class="text-caption text-weight-medium">#{{ p.id }}</q-item-section>
            <q-item-section><q-item-label lines="2" class="text-caption">{{ prTitle(p.title).text }}</q-item-label></q-item-section>
            <q-item-section v-if="stateOf(p)" side><span class="ah-pill is-small" :class="stateOf(p).cls">{{ stateOf(p).label }}</span></q-item-section>
          </q-item>
        </q-list>
      </q-menu>
    </q-btn>
    <q-btn v-if="w.enabled" flat round dense size="sm" icon="refresh" :loading="w.checking" aria-label="Check now" @click="checkNow" />
    <q-toggle :model-value="w.enabled" :disable="busy" dense :aria-label="`Turn the ${meta.label} on or off`" @update:model-value="toggle" />
  </div>

  <!-- full card on Home -->
  <div v-else-if="w" class="ah-card q-pa-md">
    <div class="row items-center no-wrap q-gutter-x-md">
      <div class="ah-icon-chip"><q-icon :name="meta.icon" size="22px" :style="w.enabled ? '' : 'opacity: 0.55'" /></div>
      <div class="col" style="min-width: 0">
        <div class="row items-center q-gutter-x-sm no-wrap">
          <div class="text-subtitle1 text-weight-bold ellipsis">{{ meta.label }}</div>
          <span class="ah-pill" :class="pill.cls"><span class="ah-dot" :class="{ 'is-pulsing': w.enabled && !w.lastError }" />{{ pill.label }}</span>
        </div>
        <div class="text-caption text-muted">{{ line }}</div>
      </div>
      <q-toggle :model-value="w.enabled" :disable="busy" color="primary" :aria-label="`Turn the ${meta.label} on or off`" @update:model-value="toggle" />
    </div>

    <div v-if="w.lastError" class="ah-alert is-error q-mt-md row no-wrap q-gutter-x-sm">
      <q-icon name="error_outline" size="18px" />
      <div class="col" style="word-break: break-word">{{ w.lastError }}</div>
    </div>
    <div v-else-if="w.enabled && w.notice" class="ah-alert is-warn q-mt-md row no-wrap q-gutter-x-sm">
      <q-icon name="warning_amber" size="18px" />
      <div class="col" style="word-break: break-word">{{ w.notice }}</div>
    </div>

    <template v-if="w.enabled && w.prs.length">
      <q-separator class="q-my-md" />
      <div class="column no-wrap q-gutter-y-xs">
        <div v-for="p in shown" :key="p.id" class="row no-wrap items-center ah-pr-row">
          <a :href="p.url" target="_blank" rel="noopener" class="col row no-wrap items-center ah-pr-link">
            <span class="text-caption text-weight-bold text-muted" style="min-width: 40px">#{{ p.id }}</span>
            <span v-if="prTitle(p.title).key" class="ah-key">{{ prTitle(p.title).key }}</span>
            <span class="col ellipsis text-body2" style="min-width: 0">{{ prTitle(p.title).text }}</span>
          </a>
          <a v-if="stateOf(p)" :href="p.pipelineUrl || p.url" target="_blank" rel="noopener" class="ah-pill is-small" :class="stateOf(p).cls" :title="p.build ? `Pipeline #${p.build}` : ''">{{ stateOf(p).label }}</a>
          <q-btn v-if="p.preview" flat round dense size="sm" icon="public" :href="p.preview" target="_blank" rel="noopener" :class="p.previewUp ? 'text-positive' : 'text-muted'" :aria-label="`Preview ${p.previewUp ? 'live' : 'down'}`">
            <q-tooltip>{{ p.previewUp ? 'Preview is live' : 'Preview is down' }}</q-tooltip>
          </q-btn>
          <q-icon v-else-if="!stateOf(p)" name="open_in_new" size="14px" class="text-muted" />
        </div>
        <q-btn v-if="w.prs.length > LIMIT" flat dense no-caps size="sm" class="self-start text-muted" :label="all ? 'Show fewer' : `Show all ${w.prs.length}`" @click="all = !all" />
      </div>
    </template>

    <div v-if="w.enabled || w.chatId" class="row items-center justify-end q-gutter-x-sm q-mt-md">
      <q-btn v-if="w.enabled" flat dense no-caps icon="refresh" label="Check now" :loading="w.checking" @click="checkNow" />
      <q-btn v-if="w.chatId" unelevated rounded no-caps color="primary" icon-right="arrow_forward" label="Open chat" @click="go(`#/chat/${w.chatId}`)" />
    </div>
  </div>
</template>

<script setup>
import { useQuasar } from 'quasar'
import { computed, ref } from 'vue'
import { WATCH, ago, api, go, prTitle, state } from '../store.js'

const props = defineProps({ wkey: { type: String, required: true }, compact: Boolean })
const $q = useQuasar()
const busy = ref(false)
const all = ref(false)
const LIMIT = 4

const w = computed(() => state.watchers[props.wkey])
const meta = computed(() => WATCH[props.wkey] || { label: props.wkey, icon: 'visibility' })
const shown = computed(() => all.value ? w.value.prs : w.value.prs.slice(0, LIMIT))
const pill = computed(() => !w.value.enabled ? { label: 'Off', cls: '' }
  : w.value.lastError ? { label: 'Error', cls: 'is-error' }
    : { label: 'Live', cls: 'is-live' })

const STATES = {
  SUCCESSFUL: { label: 'Passed', cls: 'is-live' },
  FAILED: { label: 'Failed', cls: 'is-error' },
  INPROGRESS: { label: 'Running', cls: 'is-info' },
  HALTED: { label: 'Halted', cls: 'is-warn' },
  STUCK: { label: 'Stuck?', cls: 'is-warn' },
  STOPPED: { label: 'Stopped', cls: '' }
}
const stateOf = p => p.state && (p.state === 'HALTED' && p.action === 'resumed' ? { label: 'Resumed', cls: 'is-info' } : STATES[p.state])

const line = computed(() => {
  if (!w.value.enabled) return meta.value.blurb
  if (!w.value.lastCheck) return 'Starting…'
  const n = w.value.prs.length
  const count = s => w.value.prs.filter(p => p.state === s && p.action !== 'resumed').length
  const extra = props.wkey === 'pipewatch' ? [count('HALTED') && `${count('HALTED')} halted`, count('FAILED') && `${count('FAILED')} failed`].filter(Boolean) : []
  return [`${n} open PR${n === 1 ? '' : 's'}`, ...extra, `checked ${ago(w.value.lastCheck)}`, `every ${w.value.intervalMinutes} min`].join(' · ')
})

const fail = e => $q.notify({ type: 'negative', message: e.message })
const put = s => { state.watchers[s.key] = s }

async function toggle (enabled) {
  busy.value = true
  try {
    const s = await api(`/api/watchers/${props.wkey}`, { method: 'POST', body: { enabled } })
    put(s)
    if (enabled && !props.compact && s.chatId) go(`#/chat/${s.chatId}`)
  } catch (e) {
    fail(e)
  } finally {
    busy.value = false
  }
}

const checkNow = () => api(`/api/watchers/${props.wkey}/check`, { method: 'POST' }).then(put, fail)
</script>

<style scoped>
.ah-pr-row { padding: 4px 8px; margin: 0 -8px; border-radius: 10px; gap: 8px; min-width: 0; }
.ah-pr-row:hover { background: var(--ah-surface); }
.ah-pr-link { color: inherit; text-decoration: none; gap: 8px; min-width: 0; padding: 2px 0; }
.ah-key { flex: none; font-size: 11px; font-weight: 600; letter-spacing: 0.02em; padding: 1px 7px; border-radius: 6px; color: var(--ah-link); background: var(--ah-accent-soft); }
a.ah-pill { text-decoration: none; flex: none; }
</style>
