<template>
  <q-page class="ah-page">
    <div class="ah-page-head row items-start no-wrap q-gutter-x-sm">
      <div class="col">
        <div class="text-h6 text-weight-bold">Tickets</div>
        <div class="text-body2 text-muted">Where each of your tickets is: its stage in the team's Jira workflow, moved on when a PR is further along, with what Agent Hub is doing on it and what waits for you. Done shows the last {{ b?.doneDays || 14 }} days.</div>
      </div>
      <q-btn flat dense no-caps size="sm" class="ah-ghost" icon="refresh" label="Check Jira" :loading="checking" @click="checkJira" />
    </div>

    <q-skeleton v-if="!b" type="rect" height="220px" animation="wave" />
    <template v-else>
      <div v-if="!b.jira" class="ah-alert is-warn q-mb-md"><q-icon name="warning" class="q-mr-xs" />Add JIRA_API_TOKEN to .env so Agent Hub can see the tickets assigned to you.</div>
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
        <q-btn unelevated rounded dense no-caps class="q-px-sm" :class="onlyYou ? 'bg-warning text-dark' : 'ah-surface'" icon="priority_high" :label="`Needs you · ${b.needsYou}`" :aria-pressed="onlyYou" @click="onlyYou = !onlyYou" />
        <q-btn v-if="stage || onlyYou || search" flat dense no-caps class="ah-ghost" icon="close" label="Clear filters" @click="clear" />
        <q-input v-model="search" dense outlined clearable class="col" style="min-width: 160px; max-width: 320px" placeholder="Find a ticket" aria-label="Find a ticket by key or words">
          <template #prepend><q-icon name="search" size="18px" /></template>
        </q-input>
      </div>

      <section v-for="g in groups" :key="g.id" class="q-mb-lg">
        <div class="ah-section-title row items-center no-wrap">
          <span class="ah-swatch q-mr-sm" :style="{ background: stageColor(g.id) }" />{{ g.label }} <span class="ah-chip q-ml-xs">{{ g.rows.length }}</span>
        </div>
        <div class="ah-card ah-list">
          <div v-for="r in shown(g)" :key="r.key" class="ah-row column no-wrap q-gutter-y-xs">
            <div class="row no-wrap items-start q-gutter-x-sm">
              <div class="col" style="min-width: 0">
                <div class="text-body2 ah-clamp-2"><a :href="r.url" target="_blank" rel="noopener" class="ah-key">{{ r.key }}</a> {{ r.summary }}</div>
                <div class="text-caption text-muted">{{ [r.status || 'No Jira status', r.priority && `${r.priority} priority`, r.type, r.updated && ago(r.updated)].filter(Boolean).join(' · ') }}</div>
              </div>
              <q-btn v-if="r.task?.chatId" flat round dense size="sm" icon="forum" class="ah-ghost" :aria-label="`Open the task chat for ${r.key}`" :href="`#/chat/${r.task.chatId}`"><q-tooltip>Open its task chat</q-tooltip></q-btn>
            </div>

            <!-- how far along the workflow it is -->
            <div class="row items-center no-wrap q-gutter-x-sm">
              <div class="ah-track" :aria-label="`Stage ${stageIndex(r.stage) + 1} of ${FLOW.length}: ${stageLabel(r.stage)}`" role="img">
                <span v-for="(id, i) in FLOW" :key="id" :style="{ background: r.stage === 'hold' ? 'var(--ah-border)' : i <= stageIndex(r.stage) ? stageColor(r.stage) : 'var(--ah-border)' }" />
              </div>
              <span class="text-caption text-muted">{{ stageLabel(r.stage) }}</span>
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
          <q-btn v-if="g.rows.length > shown(g).length" flat dense no-caps class="ah-ghost full-width" icon="expand_more" :label="`Show all ${g.rows.length}`" @click="openDone = true" />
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
import { ago, api, state } from '../store.js'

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
// Done lists only the latest few until asked, unless the user filtered down to it
const openDone = ref(false)
const shown = g => g.id === 'done' && !openDone.value && !stage.value && !search.value ? g.rows.slice(0, 3) : g.rows

const fail = e => $q.notify({ type: 'negative', message: e.message })
// a refetch keeps the rows on screen; only the first load shows a placeholder
const load = () => api('/api/board').then(r => { b.value = r }, fail)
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
.ah-key { color: var(--ah-link); font-weight: 600; text-decoration: none; }
.ah-key:hover { text-decoration: underline; }
a.ah-pill { text-decoration: none; }
a.ah-pill:hover { filter: brightness(0.95); }
.ah-clamp-2 { display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; overflow-wrap: anywhere; }
/* the split bar: parts separated by a 2px gap of the card, rounded only at the bar's two ends */
.ah-split { display: flex; gap: 2px; height: 10px; border-radius: 4px; overflow: hidden; }
.ah-split-part { min-width: 6px; }
.ah-stage-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 6px; }
@media (min-width: 600px) { .ah-stage-grid { grid-template-columns: repeat(4, minmax(0, 1fr)); } }
.ah-stage { display: flex; align-items: center; gap: 8px; padding: 8px 10px; border-radius: 12px; border: 1px solid var(--ah-border); background: var(--ah-card); color: inherit; font: inherit; font-size: 13px; cursor: pointer; min-width: 0; }
.ah-stage:hover { background: var(--ah-surface); }
.ah-stage:focus-visible { outline: 2px solid var(--q-primary); outline-offset: 1px; }
.ah-stage.is-on { border-color: var(--q-primary); background: var(--ah-accent-soft); }
.ah-stage.is-empty { color: var(--ah-muted); }
.ah-stage-count { font-size: 18px; font-weight: 600; line-height: 1; }
.ah-swatch { flex: none; width: 10px; height: 10px; border-radius: 3px; display: inline-block; }
/* the per-ticket track: one short bar per workflow stage, filled up to where the ticket is */
.ah-track { display: flex; gap: 2px; }
.ah-track span { width: 16px; height: 4px; border-radius: 2px; }
</style>
