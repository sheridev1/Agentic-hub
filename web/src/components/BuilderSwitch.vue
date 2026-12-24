<template>
  <!-- on every page: stop every builder and keep new ones from starting, or let them go on -->
  <template v-if="s?.enabled">
    <span v-if="$q.screen.gt.sm && (on || s.paused || waiting)" class="ah-pill q-mr-sm" :class="on ? 'is-live' : s.paused ? 'is-warn' : ''"><span class="ah-dot" :class="{ 'is-pulsing': on }" />{{ line }}</span>
    <q-btn v-if="s.paused" unelevated dense no-caps color="primary" icon="play_circle" :label="tight ? undefined : 'Resume builders'" aria-label="Resume builders" class="q-px-sm q-mr-xs" :loading="busy" @click="set(false)"><q-tooltip>Stopped work carries on, and waiting tasks start</q-tooltip></q-btn>
    <q-btn v-else flat dense no-caps :text-color="on ? 'negative' : undefined" icon="stop_circle" :label="tight ? undefined : 'Stop builders'" aria-label="Stop builders" class="q-px-sm q-mr-xs" :class="on ? 'ah-btn-quiet' : 'ah-ghost'" :loading="busy" @click="set(true)"><q-tooltip>Stops all builders now. Nothing new starts until you resume.</q-tooltip></q-btn>
  </template>
</template>

<script setup>
import { useQuasar } from 'quasar'
import { computed, ref } from 'vue'
import { api, state } from '../store.js'

const $q = useQuasar()
const busy = ref(false)
const s = computed(() => state.tasks)
const tight = computed(() => $q.screen.lt.sm && state.approvals.length > 0) // a phone has no room for both labels and the page's name
const work = computed(() => (s.value?.tasks || []).filter(t => t.kind !== 'ask'))
const on = computed(() => work.value.filter(t => t.working || t.status === 'running').length)
const waiting = computed(() => work.value.filter(t => t.status === 'queued').length)
const line = computed(() => {
  if (s.value.paused) return `${on.value ? `Stopping ${on.value}` : 'Builders are stopped'}${waiting.value ? ` · ${waiting.value} waiting` : ''}`
  return `${on.value ? `${on.value} builder${on.value === 1 ? '' : 's'} working` : 'No builder working'}${waiting.value ? ` · ${waiting.value} waiting` : ''}`
})
async function set (stop) {
  busy.value = true
  try {
    state.tasks = await api(`/api/tasks/${stop ? 'stop-all' : 'resume-all'}`, { method: 'POST' })
    $q.notify({ type: 'positive', message: stop ? 'Builders stopped. Nothing starts until you press Resume builders.' : 'Builders resumed.' })
  } catch (e) { $q.notify({ type: 'negative', message: e.message }) } finally { busy.value = false }
}
</script>
