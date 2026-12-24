<template>
  <q-page class="ah-page">
    <div class="ah-page-head">
      <div class="col">
        <h1>Tickets</h1>
        <p>Where each of your tickets stands, and which ones need you. Finished tickets stay for {{ b?.doneDays || 14 }} days.</p>
      </div>
      <q-btn flat dense no-caps class="ah-ghost" icon="refresh" label="Refresh" :loading="checking" @click="checkJira" />
    </div>

    <q-skeleton v-if="!b" type="rect" height="220px" animation="wave" />
    <template v-else>
      <jira-note v-if="!b.jira" />
      <div v-else-if="b.ticketsError" class="ah-alert is-error q-mb-md"><q-icon name="error" class="q-mr-xs" />Jira: {{ b.ticketsError }}</div>

      <!-- where every ticket sits: one bar split by stage (one hue, darker further along), and a tile per stage -->
      <div class="ah-card q-pa-md q-mb-lg">
        <div class="row items-baseline q-mb-sm">
          <div class="col text-body2"><b>{{ b.rows.length }}</b> tickets<span class="text-muted"> · {{ open }} open · checked {{ b.ticketsAt ? ago(b.ticketsAt) : 'not yet' }}</span></div>
        </div>
        <div class="ah-split q-mb-md" role="img" :aria-label="b.stages.filter(s => s.count).map(s => `${s.label} ${s.count}`).join(', ')">
          <div v-for="s in b.stages.filter(s => s.count)" :key="s.id" class="ah-split-part" :style="{ flex: s.count, background: stageColor(s.id) }">
            <q-tooltip>{{ s.label }}: {{ s.count }} {{ s.count === 1 ? 'ticket' : 'tickets' }}</q-tooltip>
          </div>
        </div>
        <div class="ah-stage-grid">
          <button v-for="s in b.stages" :key="s.id" type="button" class="ah-stage" :class="{ 'is-on': stage === s.id, 'is-empty': !s.count }" :aria-pressed="stage === s.id" @click="stage = stage === s.id ? '' : s.id">
            <span class="ah-swatch" :style="{ background: stageColor(s.id) }" />
            <span class="col ellipsis text-left">{{ s.label }}</span>
            <span class="ah-stage-count">{{ s.count }}</span>
          </button>
        </div>
      </div>

      <!-- filters: one row, above the list -->
      <div class="row items-center q-gutter-sm q-mb-md">
        <q-btn unelevated rounded dense no-caps class="q-px-sm" :class="onlyYou ? 'bg-warning text-dark' : 'ah-btn-quiet'" icon="priority_high" :label="`Needs you · ${b.needsYou}`" :aria-pressed="onlyYou" @click="onlyYou = !onlyYou" />
        <q-btn v-if="stage || onlyYou || search" flat dense no-caps class="ah-ghost" icon="close" label="Clear filters" @click="clear" />
        <q-input v-model="search" dense outlined clearable class="col" style="min-width: 160px; max-width: 320px" placeholder="Find a ticket" aria-label="Find a ticket by key or words">
          <template #prepend><q-icon name="search" size="18px" /></template>
        </q-input>
        <q-space />
        <q-btn v-if="groups.length" flat dense no-caps class="ah-ghost" :icon="anyOpen ? 'unfold_less' : 'unfold_more'" :label="anyOpen ? 'Collapse all' : 'Expand all'" @click="toggleAll" />
      </div>

      <section v-for="g in groups" :key="g.id" class="ah-card ah-group q-mb-sm">
        <h2 class="ah-group-head">
          <button type="button" :aria-expanded="isOpen(g.id)" :aria-controls="`stage-${g.id}`" @click="toggle(g.id)">
            <q-icon name="chevron_right" size="22px" class="ah-chevron" :class="{ 'is-open': isOpen(g.id) }" />
            <span class="ah-swatch" :style="{ background: stageColor(g.id) }" />
            <span>{{ g.label }}</span><span class="ah-chip">{{ g.rows.length }}</span>
            <q-space />
            <span v-if="needing(g)" class="ah-pill is-small is-warn">{{ needing(g) }} need{{ needing(g) === 1 ? 's' : '' }} you</span>
          </button>
        </h2>
        <div v-if="isOpen(g.id)" :id="`stage-${g.id}`" class="ah-list">
          <div v-for="r in g.rows" :key="r.key" class="ah-row column no-wrap q-gutter-y-xs">
            <div class="row no-wrap items-start q-gutter-x-sm">
              <div class="col" style="min-width: 0">
                <div class="ah-clamp-2 ah-name" :title="r.summary"><a :href="r.url" target="_blank" rel="noopener">{{ niceTitle(`${r.key} ${r.summary}`).text }}</a></div>
                <div class="ah-ref" style="white-space: normal">{{ [r.key, r.status || 'No Jira status', r.priority && `${r.priority} priority`, r.type, r.updated && ago(r.updated)].filter(Boolean).join(' · ') }}</div>
              </div>
              <q-btn v-if="r.task && !r.task.stopping && (r.task.working || ['running', 'queued'].includes(r.task.status))" flat dense no-caps text-color="negative" icon="stop_circle" label="Stop" class="ah-btn-quiet q-px-sm" :aria-label="`Stop the builder on ${r.key}`" :loading="stopping === r.task.id" @click="stopTask(r.task.id)" />
              <q-btn v-if="r.task?.chatId" flat round dense size="sm" icon="forum" class="ah-ghost" :aria-label="`Open the task chat for ${r.key}`" :href="`#/chat/${r.task.chatId}`"><q-tooltip>Open its task chat</q-tooltip></q-btn>
            </div>

            <div v-if="r.needs.length || r.task || r.prs.length" class="row items-center q-gutter-xs">
              <span v-for="n in r.needs" :key="n" class="ah-pill is-small" :class="/failed|blocked/.test(n) ? 'is-error' : 'is-warn'"><q-icon :name="/failed|blocked/.test(n) ? 'error' : 'priority_high'" size="14px" />{{ n }}</span>
              <a v-if="r.task?.working" class="ah-pill is-small is-live" :href="`#/chat/${r.task.chatId}`"><span class="ah-dot is-pulsing" />{{ r.task.phase || 'Builder working' }}</a>
              <span v-else-if="r.task?.status === 'queued'" class="ah-pill is-small is-info"><q-icon name="schedule" size="14px" />Queued for a builder</span>
              <template v-for="p in r.prs" :key="p.id">
                <a class="ah-pill is-small" :class="p.state === 'MERGED' ? 'is-live' : ''" :href="p.url" target="_blank" rel="noopener">
                  <q-icon :name="p.state === 'MERGED' ? 'merge' : p.state === 'DECLINED' ? 'block' : 'call_split'" size="14px" />PR #{{ p.id }}{{ p.state === 'MERGED' ? ' merged' : p.state === 'DECLINED' ? ' declined' : '' }}
                </a>
                <template v-if="p.state === 'OPEN'">
                  <span class="ah-pill is-small" :class="p.approvals.length ? 'is-live' : ''"><q-icon :name="p.approvals.length ? 'thumb_up' : 'hourglass_empty'" size="14px" />{{ p.approvals.length ? `Approved by ${p.approvals.join(', ')}` : 'No approval yet' }}</span>
                  <a v-if="PIPE[p.pipeline]" class="ah-pill is-small" :class="PIPE[p.pipeline].cls" :href="p.pipelineUrl || p.url" target="_blank" rel="noopener"><q-icon :name="PIPE[p.pipeline].icon" size="14px" />{{ PIPE[p.pipeline].label }}</a>
                  <a v-if="p.preview" class="ah-pill is-small is-info" :href="p.preview" target="_blank" rel="noopener"><q-icon name="open_in_new" size="14px" />Preview</a>
                </template>
              </template>
              <span v-if="r.task?.costUsd" class="text-caption text-muted q-ml-xs">${{ r.task.costUsd.toFixed(2) }}</span>
            </div>
          </div>
        </div>
      </section>

      <div v-if="!groups.length" class="column items-center text-muted q-pa-xl text-center">
        <q-icon name="dashboard" size="44px" class="q-mb-sm" style="opacity: 0.5" />
        {{ b.rows.length ? 'No ticket matches these filters.' : 'No tickets yet. Agent Hub checks Jira every few minutes.' }}
      </div>
    </template>
  </q-page>
</template>

<script setup>
import { useQuasar } from 'quasar'
import { computed, onMounted, onUnmounted, ref, watch } from 'vue'
import { ago, api, niceTitle, state } from '../store.js'
import JiraNote from './JiraNote.vue'

const $q = useQuasar()
const b = ref(null)
const stage = ref('')
const onlyYou = ref(false)
const search = ref('')
const checking = ref(false)

// the workflow in order (On hold sits outside it); one hue, lighter at the start, full at Done
const FLOW = ['todo', 'dev', 'review', 'testing', 'merge', 'shipping', 'done']
const STEP = [20, 33, 46, 59, 72, 86, 100]
const stageIndex = id => FLOW.indexOf(id)
const stageColor = id => id === 'hold' ? 'color-mix(in srgb, var(--ah-muted) 45%, var(--ah-surface))' : `color-mix(in srgb, var(--ah-ramp) ${STEP[stageIndex(id)]}%, var(--ah-surface))`
const stageLabel = id => b.value?.stages.find(s => s.id === id)?.label || id
const PIPE = {
  SUCCESSFUL: { label: 'Pipeline passed', icon: 'check_circle', cls: 'is-live' },
  FAILED: { label: 'Pipeline failed', icon: 'error', cls: 'is-error' },
  ERROR: { label: 'Pipeline failed', icon: 'error', cls: 'is-error' },
  INPROGRESS: { label: 'Pipeline running', icon: 'sync', cls: 'is-info' },
  PENDING: { label: 'Pipeline waiting', icon: 'schedule', cls: 'is-info' },
  HALTED: { label: 'Pipeline halted', icon: 'pause_circle', cls: 'is-warn' },
  PAUSED: { label: 'Pipeline paused', icon: 'pause_circle', cls: 'is-warn' },
  STOPPED: { label: 'Pipeline stopped', icon: 'stop_circle', cls: 'is-warn' }
}

const open = computed(() => b.value.rows.filter(r => r.stage !== 'done').length)
const groups = computed(() => {
  const q = (search.value || '').trim().toLowerCase()
  const rows = b.value.rows.filter(r =>
    (!stage.value || r.stage === stage.value) &&
    (!onlyYou.value || r.needs.length) &&
    (!q || `${r.key} ${r.summary} ${r.status} ${r.labels.join(' ')}`.toLowerCase().includes(q)))
  return b.value.stages.map(s => ({ ...s, rows: rows.filter(r => r.stage === s.id) })).filter(g => g.rows.length)
})
const clear = () => { stage.value = ''; onlyYou.value = false; search.value = '' }
// Each stage folds, and the choice is remembered on this device. The two long ones start folded, so every stage is
// in view. A filter or search opens its results; folding one then lasts until the filter changes.
const KEY = 'ah-tickets-folded'
const folded = ref(new Set(['todo', 'done']))
try { const saved = JSON.parse(localStorage.getItem(KEY)); if (Array.isArray(saved)) folded.value = new Set(saved) } catch {}
const filtering = computed(() => !!(stage.value || onlyYou.value || (search.value || '').trim()))
const foldedInFilter = ref(new Set())
watch([stage, onlyYou, search], () => { foldedInFilter.value = new Set() })
const now = computed(() => filtering.value ? foldedInFilter.value : folded.value)
const isOpen = id => !now.value.has(id)
function setFolded (set) {
  if (filtering.value) { foldedInFilter.value = set; return }
  folded.value = set
  try { localStorage.setItem(KEY, JSON.stringify([...set])) } catch {}
}
const toggle = id => { const set = new Set(now.value); if (!set.delete(id)) set.add(id); setFolded(set) }
const anyOpen = computed(() => groups.value.some(g => isOpen(g.id)))
const toggleAll = () => setFolded(new Set(anyOpen.value ? b.value.stages.map(x => x.id) : []))
const needing = g => g.rows.filter(r => r.needs.length).length

const fail = e => $q.notify({ type: 'negative', message: e.message })
// a refetch keeps the rows on screen; only the first load shows a placeholder
const load = () => api('/api/board').then(r => { b.value = r }, fail)
const stopping = ref('')
async function stopTask (id) {
  stopping.value = id
  try { await api(`/api/tasks/${id}/stop`, { method: 'POST' }); await load() } catch (e) { fail(e) } finally { stopping.value = '' }
}
async function checkJira () {
  checking.value = true
  try { await api('/api/tasks/poll', { method: 'POST' }); await load() } catch (e) { fail(e) } finally { checking.value = false }
}

// live: a task changed (pushed by the server), or a minute went by (the PR and pipeline watchers' news)
let timer, soon
watch(() => state.tasks, () => { clearTimeout(soon); soon = setTimeout(load, 800) })
onMounted(() => { load(); timer = setInterval(load, 60e3) })
onUnmounted(() => { clearInterval(timer); clearTimeout(soon) })
</script>

<style scoped>
.ah-group-head { margin: 0; line-height: 1.4; }
.ah-group-head button { display: flex; align-items: center; gap: 8px; width: 100%; min-height: 48px; padding: 0 14px 0 8px; border: 0; background: none; color: inherit; font: inherit; font-size: 14px; font-weight: 600; text-align: left; cursor: pointer; }
.ah-group-head button:hover { background: var(--ah-surface); }
.ah-group-head button:focus-visible { outline: 2px solid var(--ah-link); outline-offset: -2px; }
.ah-chevron { color: var(--ah-muted); transition: transform 0.15s; }
.ah-chevron.is-open { transform: rotate(90deg); }
@media (prefers-reduced-motion: reduce) { .ah-chevron { transition: none; } }
.ah-key { color: var(--ah-link); font-weight: 600; text-decoration: none; }
.ah-key:hover { text-decoration: underline; }
a.ah-pill { text-decoration: none; }
a.ah-pill:hover { filter: brightness(0.95); }
.ah-clamp-2 { display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; overflow-wrap: anywhere; }
/* the split bar: parts separated by a 2px gap of the card, rounded only at the bar's two ends */
.ah-split { display: flex; gap: 2px; height: 12px; border-radius: 999px; overflow: hidden; }
.ah-split-part { min-width: 6px; }
.ah-stage-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 6px; }
@media (min-width: 600px) { .ah-stage-grid { grid-template-columns: repeat(4, minmax(0, 1fr)); } }
.ah-stage { display: flex; align-items: center; gap: 8px; padding: 8px 10px; border-radius: 11px; border: 0; background: var(--ah-surface); color: inherit; font: inherit; font-size: 13px; cursor: pointer; min-width: 0; }
.ah-stage:hover { background: color-mix(in srgb, var(--ah-ink) 8%, var(--ah-card)); }
.ah-stage:focus-visible { outline: 2px solid var(--q-primary); outline-offset: 1px; }
.ah-stage.is-on { box-shadow: inset 0 0 0 1.5px var(--ah-link); background: var(--ah-accent-soft); }
.ah-stage.is-empty { color: var(--ah-muted); }
.ah-stage-count { font-size: 18px; font-weight: 600; line-height: 1; }
.ah-swatch { flex: none; width: 10px; height: 10px; border-radius: 3px; display: inline-block; }
.ah-group { overflow: hidden; }
.ah-group .ah-list { border-top: 1px solid var(--ah-border); }
.ah-name { font-size: 15px; font-weight: 600; line-height: 1.4; }
.ah-name a { color: var(--ah-ink); }
</style>
